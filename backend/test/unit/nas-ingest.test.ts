/**
 * NS-7 單元測試:NasWriter 批次寫入、NQ4 分流、重試與去重 token、落後告警門檻、遺漏區間偵測與設定驗證。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClickHouseError, type ClickHouseWriter, type TableKey } from '../../src/infra/clickhouse/index.js';
import {
  evaluateNasStreamState,
  type NasIngestRedis,
  type NasIngestStream,
  type NasRawEntry,
  type NasStreamGap,
  type NasStreamInspect,
} from '../../src/infra/redis/nas-ingest.js';
import { loadIngestConfig, IngestConfigError } from '../../src/ingest/config.js';
import {
  chunkReadStageByHour,
  evaluateNasWriterHealth,
  MAX_READ_STAGE_HOURS_PER_INSERT,
  NasWriter,
  nasWriterHeartbeatFields,
} from '../../src/ingest/nas-writer.js';

const NOW = Date.parse('2026-12-15T02:05:00.000Z');

function fakeNasRedis(onReadNew?: () => void) {
  const queues: Record<NasIngestStream, NasRawEntry[]> = { nas_events: [], nas_files: [] };
  const acked: Record<NasIngestStream, string[]> = { nas_events: [], nas_files: [] };
  const pushedGaps: (NasStreamGap & { detectedAt: string })[] = [];
  const inspects: Record<NasIngestStream, NasStreamInspect> = {
    nas_events: { stream: 'nas_events', length: 0, pending: 0, lag: 0, unprocessed: 0, oldestUnprocessedAgeMs: 0, gap: null },
    nas_files: { stream: 'nas_files', length: 0, pending: 0, lag: 0, unprocessed: 0, oldestUnprocessedAgeMs: 0, gap: null },
  };

  const redis: NasIngestRedis = {
    async ensureGroup() {
      return true;
    },
    async readPending() {
      return [];
    },
    async readNew(streams, count) {
      onReadNew?.();
      const out: Partial<Record<NasIngestStream, NasRawEntry[]>> = {};
      for (const s of streams) {
        if (queues[s].length) out[s] = queues[s].splice(0, count);
      }
      return out;
    },
    async ack(s, ids) {
      acked[s].push(...ids);
    },
    async inspectStream(s) {
      return inspects[s];
    },
    async pushGap(g) {
      pushedGaps.push(g);
    },
    async quit() {
      return undefined;
    },
  };
  return { redis, queues, acked, pushedGaps, inspects };
}

function fakeCh() {
  const inserted: { table: TableKey; rows: readonly Record<string, unknown>[]; token: string }[] = [];
  let failTimes = 0;
  let failErr: Error = new ClickHouseError('ClickHouse 連線失敗:ECONNREFUSED', undefined, undefined);
  const ch: ClickHouseWriter = {
    async insert(table, rows, token) {
      if (failTimes > 0) {
        failTimes--;
        throw failErr;
      }
      inserted.push({ table, rows, token });
    },
    async insertJson() {
      return undefined;
    },
    async ping() {
      return undefined;
    },
    async trafficSeqnos() {
      return new Set();
    },
    async gpKeys() {
      return new Set();
    },
  };
  return {
    ch,
    inserted,
    setFail: (n: number, err?: Error) => {
      failTimes = n;
      if (err) failErr = err;
    },
  };
}

describe('NS-7: NasWriter 批次寫入、NQ4 分流與失敗重試', () => {
  it('events / files 即時寫入、NQ4 非敏感 Read 進暫存表、去重 token 正確且寫完才 XACK', async () => {
    let t = NOW;
    const r = fakeNasRedis(() => {
      t += 150;
    });
    const c = fakeCh();
    const cfgReader = {
      getLists: () => ({ sensitiveShares: new Set(['hr-secret']), adminAccounts: new Set(['testadmin']) }),
    };
    const w = new NasWriter(r.redis, c.ch, cfgReader, { batchMs: 100, batchMax: 1000 }, async () => undefined, () => t);

    r.queues.nas_events.push({
      id: '1765764000000-0',
      host: 'GSMC-NAS',
      receivedAt: '2026-12-15T02:00:00.000Z',
      raw:
        '<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - ' +
        '[synolog@6574 event_id="0x0015" synotype="Connection" luser="nas-test01" arg_3="192.0.2.10" arg_4="DSM"][meta sequenceId="10"] \uFEFFfail',
    });
    r.queues.nas_files.push(
      {
        id: '1765764001000-0',
        host: 'GSMC-NAS',
        receivedAt: '2026-12-15T02:00:01.000Z',
        raw:
          '<14>1 2026-12-15T10:00:01+08:00 GSMC-NAS WinFileService - - ' +
          '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="nas-test01" event="delete" isdir="File" fsize="10 Bytes" fname="/PUB/a.txt"][meta sequenceId="11"] \uFEFFdel',
      },
      {
        id: '1765764001000-1',
        host: 'GSMC-NAS',
        receivedAt: '2026-12-15T02:00:01.000Z',
        raw:
          '<14>1 2026-12-15T10:00:01+08:00 GSMC-NAS WinFileService - - ' +
          '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="nas-test01" event="read" isdir="File" fsize="10 Bytes" fname="/PUB/b.txt"][meta sequenceId="12"] \uFEFFread',
      },
      {
        id: '1765764001000-2',
        host: 'GSMC-NAS',
        receivedAt: '2026-12-15T02:00:01.000Z',
        raw:
          '<14>1 2026-12-15T10:00:01+08:00 GSMC-NAS WinFileService - - ' +
          '[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="nas-test01" event="read" isdir="File" fsize="10 Bytes" fname="/HR-SECRET/c.xlsx"][meta sequenceId="13"] \uFEFFread',
      },
    );

    await w.init();
    await w.cycle(new AbortController().signal);

    assert.equal(c.inserted.length, 3);
    assert.equal(c.inserted[0]!.table, 'nas_events');
    assert.equal(c.inserted[0]!.token, 'nas:events:1765764000000-0_1765764000000-0');

    assert.equal(c.inserted[1]!.table, 'nas_file_ops');
    assert.equal(c.inserted[1]!.rows.length, 2, 'delete + 敏感 read 進 nas_file_ops');
    assert.equal(c.inserted[1]!.token, 'nas:files:1765764001000-0_1765764001000-2');

    assert.equal(c.inserted[2]!.table, 'nas_file_read_stage');
    assert.equal(c.inserted[2]!.rows.length, 1, '非敏感 read 進短 TTL 暫存表');
    assert.equal(c.inserted[2]!.token, 'nas:files:1765764001000-0_1765764001000-2:read');

    assert.deepEqual(r.acked.nas_events, ['1765764000000-0']);
    assert.deepEqual(r.acked.nas_files, ['1765764001000-0', '1765764001000-1', '1765764001000-2']);
    assert.equal(w.status.counts.nas_files.inserted, 2);
    assert.equal(w.status.counts.nas_files.readStageInserted, 1);
  });

  it('ClickHouse 失敗不 XACK、退避重試成功後才 ACK;錯誤訊息自動遮罩假權杖', async () => {
    let t = NOW;
    const r = fakeNasRedis(() => {
      t += 150;
    });
    const c = fakeCh();
    const fakeTok = 'FAKE_LEAK_TOKEN_777';
    c.setFail(
      2,
      new ClickHouseError(
        `<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0014" arg_5="${fakeTok}"]`,
        undefined,
        500,
      ),
    );
    let waits = 0;
    const w = new NasWriter(
      r.redis,
      c.ch,
      undefined,
      { batchMs: 100, batchMax: 100 },
      async () => {
        waits++;
      },
      () => t,
    );
    r.queues.nas_events.push({
      id: '1765764000000-0',
      host: 'GSMC-NAS',
      receivedAt: '2026-12-15T02:00:00.000Z',
      raw: '<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - [synolog@6574 event_id="0x0015" synotype="Connection" luser="u"][meta sequenceId="1"] \uFEFFx',
    });

    await w.init();
    await w.cycle(new AbortController().signal);
    assert.equal(waits, 2);
    assert.equal(w.status.insertFailures, 2);
    assert.equal(w.status.failing, 0);
    assert.deepEqual(r.acked.nas_events, ['1765764000000-0']);
    assert.ok(!w.status.lastError?.message.includes(fakeTok), '心跳錯誤訊息不得含假權杖');
  });

  it('S1: nas_file_read_stage 單批跨超過 50 個小時分區時確定性拆批,單次 INSERT 不觸發 max_partitions_per_insert_block', async () => {
    // 建 125 筆跨 125 個不同小時(約 5 天)的非敏感 read 列
    const baseMs = Date.parse('2026-12-10T00:00:00+08:00');
    const rows = Array.from({ length: 125 }, (_, i) => {
      const iso = new Date(baseMs + i * 3_600_000 + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
      return { event_time: iso, host: 'GSMC-NAS', account: 'u1', src_ip: '::ffff:192.0.2.10', share: 'PUB', path: `f${i}.txt`, ext: 'txt', is_dir: 0 };
    });

    const chunks = chunkReadStageByHour(rows, 'nas:files:1-0_125-0:read');
    assert.equal(chunks.length, Math.ceil(125 / MAX_READ_STAGE_HOURS_PER_INSERT));
    assert.deepEqual(
      chunks.map((c) => c.token),
      ['nas:files:1-0_125-0:read:p0', 'nas:files:1-0_125-0:read:p1', 'nas:files:1-0_125-0:read:p2'],
    );
    for (const c of chunks) {
      const hours = new Set(c.rows.map((x) => x.event_time.slice(0, 13)));
      assert.ok(hours.size <= MAX_READ_STAGE_HOURS_PER_INSERT);
    }
    assert.equal(chunks.reduce((n, c) => n + c.rows.length, 0), 125);

    // 同一批在 NasWriter 內實際寫入時應拆成 3 次 INSERT 並全數 XACK
    let t = NOW;
    const r = fakeNasRedis(() => {
      t += 150;
    });
    const c = fakeCh();
    for (let i = 0; i < 125; i++) {
      const tsIso = new Date(baseMs + i * 3_600_000).toISOString().replace('Z', '+00:00');
      r.queues.nas_files.push({
        id: `${1765764000000 + i}-0`,
        host: 'GSMC-NAS',
        receivedAt: new Date(NOW).toISOString(),
        raw:
          `<14>1 ${tsIso} GSMC-NAS WinFileService - - ` +
          `[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="u1" event="read" isdir="File" fsize="10 Bytes" fname="/PUB/f${i}.txt"][meta sequenceId="${i + 1}"] \uFEFFread`,
      });
    }
    const w = new NasWriter(r.redis, c.ch, undefined, { batchMs: 100, batchMax: 1000 }, async () => undefined, () => t);
    await w.init();
    await w.cycle(new AbortController().signal);
    const stageCalls = c.inserted.filter((x) => x.table === 'nas_file_read_stage');
    assert.equal(stageCalls.length, 3);
    assert.equal(r.acked.nas_files.length, 125);
  });
});

describe('NS-7: 落後告警門檻與遺漏區間偵測', () => {
  it('年齡門檻:<= 10 分鐘 ok、> 10 分鐘 lagging、> 30 分鐘 nasLagAlert=1;有 gap 時 nasState=gap', () => {
    const opts = { lagWarnMs: 600_000, lagAlertMs: 1_800_000 };
    const base = { ready: true, schemaError: false, failing: 0, gaps: {} as Partial<Record<NasIngestStream, NasStreamGap>>, oldestAgeMs: { nas_events: 0, nas_files: 600_000 } };

    assert.deepEqual(evaluateNasWriterHealth(base, opts), { state: 'ok', lagAlert: false, maxOldestAgeMs: 600_000 });
    assert.deepEqual(
      evaluateNasWriterHealth({ ...base, oldestAgeMs: { nas_events: 0, nas_files: 600_001 } }, opts),
      { state: 'lagging', lagAlert: false, maxOldestAgeMs: 600_001 },
    );
    assert.deepEqual(
      evaluateNasWriterHealth({ ...base, oldestAgeMs: { nas_events: 0, nas_files: 1_800_001 } }, opts),
      { state: 'lagging', lagAlert: true, maxOldestAgeMs: 1_800_001 },
    );
    assert.deepEqual(
      evaluateNasWriterHealth(
        {
          ...base,
          gaps: { nas_files: { type: 'nas_files', kind: 'undelivered-trimmed', from: '100-0', to: '200-0', missed: 50 } },
          oldestAgeMs: { nas_events: 0, nas_files: 1_900_000 },
        },
        opts,
      ),
      { state: 'gap', lagAlert: true, maxOldestAgeMs: 1_900_000 },
    );
  });

  it('evaluateNasStreamState 偵測 undelivered-trimmed 與 pending-trimmed,且計算最舊未處理年齡', () => {
    const now = 2_000_000;
    // 未送達即被 MAXLEN 修剪: entriesAdded(200) - entriesRead(100) - length(50) = 50 > base(0)
    const r1 = evaluateNasStreamState(
      'nas_files',
      { firstId: '1500000-0', length: 50, entriesAdded: 200 },
      { lastDelivered: '1200000-0', entriesRead: 100, pending: 0, lag: 50 },
      { count: 0, minId: null },
      '1500000-0',
      0,
      now,
    );
    assert.equal(r1.inspect.gap?.kind, 'undelivered-trimmed');
    assert.equal(r1.inspect.gap?.missed, 50);
    assert.equal(r1.newBase, 50);
    assert.equal(r1.inspect.unprocessed, 50);
    assert.equal(r1.inspect.oldestUnprocessedAgeMs, 500_000);

    // 同一基準下不再誤報第二次
    const r2 = evaluateNasStreamState(
      'nas_files',
      { firstId: '1500000-0', length: 50, entriesAdded: 200 },
      { lastDelivered: '1200000-0', entriesRead: 100, pending: 0, lag: 50 },
      { count: 0, minId: null },
      '1500000-0',
      50,
      now,
    );
    assert.equal(r2.inspect.gap, null);

    // pending-trimmed
    const r3 = evaluateNasStreamState(
      'nas_files',
      { firstId: '1600000-0', length: 10, entriesAdded: 200 },
      { lastDelivered: '1600000-0', entriesRead: 200, pending: 2, lag: 0 },
      { count: 2, minId: '1400000-0' },
      null,
      0,
      now,
    );
    assert.equal(r3.inspect.gap?.kind, 'pending-trimmed');
    assert.equal(r3.inspect.oldestUnprocessedAgeMs, 600_000);
  });

  it('NasWriter.checkHealth() 寫入遺漏區間並輸出完整心跳欄位', async () => {
    const r = fakeNasRedis();
    const c = fakeCh();
    const w = new NasWriter(r.redis, c.ch, undefined, { lagWarnMs: 600_000, lagAlertMs: 1_800_000 }, async () => undefined, () => NOW);
    await w.init();

    r.inspects.nas_files = {
      stream: 'nas_files',
      length: 500,
      pending: 10,
      lag: 490,
      unprocessed: 500,
      oldestUnprocessedAgeMs: 1_900_000,
      gap: { type: 'nas_files', kind: 'undelivered-trimmed', from: '1000-0', to: '2000-0', missed: 320 },
    };

    const { gaps } = await w.checkHealth();
    assert.equal(gaps.length, 1);
    assert.equal(r.pushedGaps.length, 1);
    assert.equal(w.status.gapCounts.nas_files, 1);

    const hb = nasWriterHeartbeatFields(w, NOW);
    assert.equal(hb.nasState, 'gap');
    assert.equal(hb.nasLagAlert, '1');
    assert.equal(hb['pending:nas_files'], '500');
    assert.equal(hb['oldestAgeMs:nas_files'], '1900000');
    assert.equal(hb['gapCount:nas_files'], '1');
    assert.equal(hb['gapMissed:nas_files'], '320');
  });
});

describe('NS-7: loadIngestConfig() NAS 設定驗證', () => {
  const baseEnv = {
    GW_ENV: 'test',
    REDIS_URL: 'redis://127.0.0.1:6379/0',
    CLICKHOUSE_URL: 'http://127.0.0.1:8123',
    CLICKHOUSE_USER: 'netops_writer',
    CLICKHOUSE_PASSWORD: 'fake-writer-password',
    NETOPS_ARCHIVE_ENABLED: '0',
  };

  it('NAS 歸檔開關預設關閉;開啟時驗證 keepDays 與 cold 密碼', () => {
    const cfgDefault = loadIngestConfig(baseEnv);
    assert.equal(cfgDefault.nasArchive, null);
    assert.equal(cfgDefault.nas.batchMs, 1000);
    assert.equal(cfgDefault.nas.batchMax, 1000);
    assert.equal(cfgDefault.nas.lagWarnMs, 600_000);
    assert.equal(cfgDefault.nas.lagAlertMs, 1_800_000);
    assert.equal(cfgDefault.nas.eventsTtlDays, 3);
    assert.equal(cfgDefault.nas.fileOpsTtlDays, 2);

    const cfgOn = loadIngestConfig({
      ...baseEnv,
      NETOPS_NAS_ARCHIVE_ENABLED: '1',
      CLICKHOUSE_COLD_PASSWORD: 'fake-cold-password',
    });
    assert.ok(cfgOn.nasArchive !== null);
    assert.equal(cfgOn.nasArchive?.keepDays, 14);
    assert.equal(cfgOn.nasArchive?.localDir, '/archive-nas-local');
    assert.equal(cfgOn.nasArchive?.nasDir, '/archive-nas');

    assert.throws(
      () => loadIngestConfig({ ...baseEnv, NETOPS_NAS_ARCHIVE_ENABLED: '2' }),
      IngestConfigError,
    );
    assert.throws(
      () => loadIngestConfig({ ...baseEnv, NAS_INGEST_LAG_WARN_SECONDS: '1800', NAS_INGEST_LAG_ALERT_SECONDS: '600' }),
      IngestConfigError,
    );
    assert.throws(
      () =>
        loadIngestConfig({
          ...baseEnv,
          GW_ENV: 'prod',
          CLICKHOUSE_PASSWORD_FILE: '',
          NETOPS_NAS_ARCHIVE_ENABLED: '1',
          INGEST_NAS_ARCHIVE_KEEP_DAYS: '100',
        }),
      IngestConfigError,
    );
  });

  it('M3: NETOPS_TTL_NAS_EVENTS_DAYS 與 NETOPS_TTL_NAS_FILE_OPS_DAYS 下限為 2（設 1 拋 IngestConfigError、設 2 通過）', () => {
    assert.throws(
      () => loadIngestConfig({ ...baseEnv, NETOPS_TTL_NAS_EVENTS_DAYS: '1' }),
      (err: unknown) => err instanceof IngestConfigError && err.message.includes('保留天數 1 會永遠不歸檔'),
    );
    assert.throws(
      () => loadIngestConfig({ ...baseEnv, NETOPS_TTL_NAS_FILE_OPS_DAYS: '1' }),
      (err: unknown) => err instanceof IngestConfigError && err.message.includes('保留天數 1 會永遠不歸檔'),
    );
    const ok = loadIngestConfig({
      ...baseEnv,
      NETOPS_TTL_NAS_EVENTS_DAYS: '2',
      NETOPS_TTL_NAS_FILE_OPS_DAYS: '2',
    });
    assert.equal(ok.nas.eventsTtlDays, 2);
    assert.equal(ok.nas.fileOpsTtlDays, 2);
  });
});
