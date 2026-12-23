/** 2026-12-21~23 Redis 滿造成的兩個問題:補漏工作卡住、丟 log 沒有人知道 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAdBackfillQueue, type AdBackfillClient } from '../../src/infra/redis/ad-backfill.js';
import { createBackfillQueue, type BackfillClient } from '../../src/infra/redis/backfill.js';
import { settleJob } from '../../src/ingest/backfill-settle.js';
import { dataQuality } from '../../src/modules/pa/data-quality.js';
import { createDropMonitor, DROP_QUIET_MS, nextDropState, type DropState } from '../../src/modules/pa/drop-monitor.js';

/** 記憶體版 Redis;oom 時會增加記憶體的指令失敗(noeviction),讀取與移除照常 */
function oomRedis() {
  const lists = new Map<string, string[]>();
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, Set<string>>();
  const s = { oom: false, rpopFails: false };
  const deny = () => {
    if (s.oom) throw Object.assign(new Error('OOM command not allowed'), { name: 'ReplyError' });
  };
  const client = {
    lpush: async (k: string, v: string) => (deny(), lists.set(k, [v, ...(lists.get(k) ?? [])]), 1),
    lindex: async (k: string, i: number) => lists.get(k)?.at(i) ?? null,
    rpop: async (k: string) => {
      if (s.rpopFails) throw new Error('Connection is closed.');
      return lists.get(k)?.pop() ?? null;
    },
    llen: async (k: string) => lists.get(k)?.length ?? 0,
    hset: async (k: string, f: Record<string, string>) => (deny(), hashes.set(k, { ...hashes.get(k), ...f }), 1),
    hgetall: async (k: string) => ({ ...hashes.get(k) }),
    expire: async () => 1,
    sadd: async (k: string, v: string) => (deny(), sets.set(k, new Set([...(sets.get(k) ?? []), v])), 1),
    srem: async (k: string, v: string) => (sets.get(k)?.delete(v), 1),
    smembers: async (k: string) => [...(sets.get(k) ?? [])],
    quit: async () => 'OK',
  };
  return { s, client, hashes };
}

describe('補漏佇列:Redis 滿時取出失敗,工作不可卡住', () => {
  const kinds = {
    PA: (c: unknown) => {
      const q = createBackfillQueue(c as BackfillClient);
      return { q, add: () => q.enqueue('2026/12/21', [{ hour: 1, files: ['/a.csv'] }], 'x') };
    },
    AD: (c: unknown) => {
      const q = createAdBackfillQueue(c as AdBackfillClient);
      return { q, add: () => q.enqueue('2026/12/21', ['/a.csv'], [], 'x') };
    },
  };
  for (const [name, make] of Object.entries(kinds)) {
    it(`${name}:OOM 時留在佇列,恢復後取得到`, async () => {
      const { s, client } = oomRedis();
      const { q, add } = make(client);
      const id = (await add())!.id;
      s.oom = true;
      await assert.rejects(q.take(), /OOM/);
      s.oom = false;
      const t = await q.take();
      assert.deepEqual([t?.id, t?.state], [id, 'running']);
      assert.equal(await q.take(), null, '取出後不在佇列');
    });
    it(`${name}:標成 running 後 RPOP 失敗,下次照樣取得到;過期或已結束的工作丟掉、不擋後面的`, async () => {
      const { s, client, hashes } = oomRedis();
      const { q, add } = make(client);
      const a = (await add())!.id;
      const b = (await add())!.id;
      const c = (await add())!.id;
      s.rpopFails = true;
      await assert.rejects(q.take());
      s.rpopFails = false;
      assert.equal((await q.take())?.id, a);
      for (const k of hashes.keys()) if (k.endsWith(b)) hashes.delete(k);
      assert.equal(await q.take(), null);
      await q.update(c, { state: 'failed' });
      assert.equal(await q.take(), null);
      assert.equal((await q.get(c))?.state, 'failed');
    });
  }

  it('結束狀態寫不進去時重試,寫成功才移出執行中;停止服務時留在執行中,重啟後標失敗', async () => {
    const { s, client } = oomRedis();
    const { q, add } = kinds.PA(client);
    const id = (await add())!.id;
    await q.take();
    s.oom = true;
    const ac = new AbortController();
    setTimeout(() => (s.oom = false), 30);
    const logs: string[] = [];
    assert.equal(await settleJob(q, id, { state: 'done' as const }, { log: (_l, m) => logs.push(m), signal: ac.signal, retryMs: 10 }), true);
    assert.equal((await q.get(id))!.state, 'done');
    assert.equal(logs.length, 1);

    const id2 = (await add())!.id;
    await q.take();
    s.oom = true;
    setTimeout(() => ac.abort(), 20);
    assert.equal(await settleJob(q, id2, { state: 'done' as const }, { log: () => {}, signal: ac.signal, retryMs: 60_000 }), false);
    s.oom = false;
    assert.deepEqual(await q.failInterrupted('重啟'), [id2]);
    assert.equal((await q.get(id2))!.state, 'failed');
  });
});

const T0 = Date.parse('2026-12-21T12:50:00+08:00');
const MIN = 60_000;
const hb = (redisFailed: number, dropped = 0, startedAt = '2026-12-17T00:23:51Z') => ({ startedAt, redisFailed: String(redisFailed), dropped: String(dropped) });

describe('PA log 遺失監看', () => {
  it('第一次只記基準;增加時開一段,安靜 10 分鐘才結束;之後再丟是新的一段', () => {
    let s = nextDropState(null, hb(900), T0);
    assert.deepEqual([s.active, s.windows.length], [false, 0]);
    s = nextDropState(s, hb(900), T0 + MIN);
    s = nextDropState(s, hb(1000, 5), T0 + 2 * MIN);
    s = nextDropState(s, hb(1000, 5), T0 + 5 * MIN);
    s = nextDropState(s, hb(1100, 5), T0 + 6 * MIN);
    assert.deepEqual(s.windows, [{ from: T0 + MIN, to: T0 + 6 * MIN, count: 205 }]);
    assert.equal(s.active, true);
    s = nextDropState(s, hb(1100, 5), T0 + 6 * MIN + DROP_QUIET_MS);
    assert.equal(s.active, false);
    s = nextDropState(s, hb(1101, 5), T0 + 60 * MIN);
    assert.equal(s.windows.length, 2);
  });
  it('收集器重啟後計數從 0 起算', () => {
    const s = nextDropState(nextDropState(null, hb(5000), T0), hb(30, 0, '2026-12-21T04:55:00Z'), T0 + 10 * MIN);
    assert.deepEqual(s.windows, [{ from: T0 + 5 * MIN, to: T0 + 10 * MIN, count: 30 }]);
  });
  it('開始與結束各記一筆日誌;心跳讀不到不丟例外、不改狀態', async () => {
    let state: DropState | null = null;
    let t = T0;
    let beat: Record<string, string> | null | Error = hb(0);
    const warns: string[] = [];
    const m = createDropMonitor({
      redis: { heartbeat: async () => { if (beat instanceof Error) throw beat; return beat; } },
      store: { loadDrops: () => state, saveDrops: (s) => void (state = s) },
      log: { info: () => {}, warn: (_o, msg) => void warns.push(msg) },
      now: () => t,
    });
    await m.check();
    for (const n of [10, 20, 30]) { t += MIN; beat = hb(n); await m.check(); }
    const before = state;
    beat = new Error('down'); await m.check();
    beat = null; await m.check();
    assert.equal(state, before);
    t += DROP_QUIET_MS; beat = hb(30); await m.check();
    assert.equal(warns.length, 2);
    assert.match(warns[1]!, /已停止/);
  });
});

describe('dataQuality', () => {
  const rec = (day: string, status: string, hours: { ftp: number; ch: number; status: string }[]) => ({ day, status, hours });
  const recon: Record<string, unknown> = {
    20261221: rec('2026/12/21', 'ok', [{ ftp: 100, ch: 100, status: 'ok' }]),
    20261222: rec('2026/12/22', 'gap', [{ ftp: 100, ch: 60, status: 'gap' }, { ftp: 100, ch: 101, status: 'excess' }]),
  };
  const at = (s: string) => Date.parse(`${s}+08:00`);
  const store = {
    readRecon: <T>(d: string) => (recon[d] ?? null) as T | null,
    loadDrops: (): DropState => ({
      startedAt: '', lost: 0, checkedAt: 0, active: true,
      windows: [
        { from: at('2026-12-21T12:54:00'), to: at('2026-12-21T13:00:00'), count: 1 },
        { from: at('2026-12-21T23:50:00'), to: at('2026-12-22T00:10:00'), count: 2 },
        { from: at('2026-12-23T09:00:00'), to: at('2026-12-23T10:00:00'), count: 3 },
      ],
    }),
  };
  it('只列期間內的;跨日要每一天都補齊才算補齊', () => {
    const q = dataQuality(store, '2026/12/21', '2026/12/22');
    assert.deepEqual(q.gaps, [{ day: '2026-12-22', missing: 40, ratio: 0.2 }]);
    assert.deepEqual(q.drops.map((d) => [d.count, d.ongoing, d.trafficBackfilled]), [[1, false, true], [2, false, false]]);
    assert.deepEqual(dataQuality(store, '2026/12/23', '2026/12/23').drops.map((d) => [d.count, d.ongoing]), [[3, true]]);
  });
});
