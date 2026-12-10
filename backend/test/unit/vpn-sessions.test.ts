/**
 * VP-2 VPN 連線紀錄:配對純函式(docs/VPN-REPORT-PLAN.md §3,依 VP-0 報告 §3 定稿)、跨日切分、日結排程(冪等、定稿、續跑、保留期)、設定。
 * 測試資料全部是假的(帳號 S000001 等、IP 用文件保留網段)。SQL Server 的寫入在 test/integration/db.int.test.ts(test:db-int)。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config.js';
import type { GpReader } from '../../src/infra/clickhouse/gp-reader.js';
import type { VpnDayRow, VpnSessionStore } from '../../src/infra/db/vpn-sessions.js';
import { MAX_OPEN_MS, logoutReason, pairSessions, splitByDay, taipeiDay, taipeiDayStart, type GpEvent, type VpnSession } from '../../src/modules/vpn/core/pairing.js';
import { createVpnSessionService, DAYS_PER_RUN, FAILED_RETRY_MS, failedBackoffMs, FINAL_AFTER_MS, MAX_DAY_RETRIES, vpnErrText } from '../../src/modules/vpn/service.js';
import { ClickHouseError } from '../../src/infra/clickhouse/index.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** 台灣時間 'YYYY-MM-DD HH:MM:SS' → UTC 毫秒 */
const tw = (s: string) => Date.parse(`${s.replace(' ', 'T')}+08:00`);

function ev(time: string, kind: 'login' | 'logout' | 'other' | 'fail', extra: Partial<GpEvent> = {}): GpEvent {
  const base: GpEvent = {
    time: tw(time), account: 'S000001', accountRaw: 'corp\\S000001', machine: 'NB000-S000001', eventId: 'gateway-getconfig', stage: 'configuration', status: 'success',
    description: '', publicIp: '203.0.113.10', privateIp: '0.0.0.0', region: 'TW', clientVer: '6.2.1', os: 'Windows',
  };
  if (kind === 'login') Object.assign(base, { eventId: 'gateway-register', stage: 'login' });
  if (kind === 'logout') Object.assign(base, { eventId: 'gateway-logout', stage: 'logout', description: 'client logout', privateIp: '172.16.3.20' });
  if (kind === 'fail') Object.assign(base, { eventId: 'portal-auth', stage: 'login', status: 'failure' });
  return { ...base, ...extra };
}
const pick = (s: VpnSession) => [taipeiText(s.loginAt), s.logoutAt === null ? null : taipeiText(s.logoutAt), s.endReason, s.durationSec];
const taipeiText = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
const UNTIL = tw('2026-12-10 03:00:00');

describe('VP-2 配對(企劃 §3 定稿)', () => {
  it('登入 + 登出 → 一筆連線,時長秒數;登出說明 client logout → logout', () => {
    const s = pairSessions([ev('2026-12-08 09:00:00', 'login'), ev('2026-12-08 17:30:00', 'logout')], { until: UNTIL });
    assert.deepEqual(s.map(pick), [['2026-12-08 09:00:00', '2026-12-08 17:30:00', 'logout', 30_600]]);
    assert.equal(s[0]!.privateIp, '172.16.3.20', '內網 IP 取之後事件的有效值(登入時是 0.0.0.0)');
    assert.equal(s[0]!.publicIp, '203.0.113.10');
    assert.equal(s[0]!.accountRaw, 'corp\\S000001');
  });

  it('登出說明對應結束原因:user session expired → expired、remove previous login → relogin、其他 → logout', () => {
    assert.equal(logoutReason('client logout'), 'logout');
    assert.equal(logoutReason('User Session Expired'), 'expired');
    assert.equal(logoutReason(' remove previous login '), 'relogin');
    assert.equal(logoutReason(''), 'logout');
    assert.equal(logoutReason('something else'), 'logout');
    const s = pairSessions([ev('2026-12-08 13:39:13', 'login'), ev('2026-12-08 17:39:40', 'logout', { description: 'user session expired' })], { until: UNTIL });
    assert.deepEqual(s.map(pick), [['2026-12-08 13:39:13', '2026-12-08 17:39:40', 'expired', 14_427]]);
  });

  it('PA 重連:同一秒先送 remove previous login 的登出再送登入(輸入順序相反也一樣)', () => {
    const events = [
      ev('2026-12-08 16:48:19', 'login'),
      ev('2026-12-08 16:54:13', 'login'),
      ev('2026-12-08 16:54:13', 'logout', { description: 'remove previous login' }),
      ev('2026-12-08 16:59:19', 'logout'),
    ];
    const want = [
      ['2026-12-08 16:48:19', '2026-12-08 16:54:13', 'relogin', 354],
      ['2026-12-08 16:54:13', '2026-12-08 16:59:19', 'logout', 306],
    ];
    assert.deepEqual(pairSessions(events, { until: UNTIL }).map(pick), want);
    assert.deepEqual(pairSessions([...events].reverse(), { until: UNTIL }).map(pick), want);
  });

  it('登出前又登入(沒有登出事件)→ 前一段 relogin,結束 = 下一次登入', () => {
    const s = pairSessions([ev('2026-12-08 09:00:00', 'login'), ev('2026-12-08 10:00:00', 'login'), ev('2026-12-08 11:00:00', 'logout')], { until: UNTIL });
    assert.deepEqual(s.map(pick), [
      ['2026-12-08 09:00:00', '2026-12-08 10:00:00', 'relogin', 3600],
      ['2026-12-08 10:00:00', '2026-12-08 11:00:00', 'logout', 3600],
    ]);
  });

  it('同一秒的短連線:登入在登出之前', () => {
    const s = pairSessions([ev('2026-12-08 09:00:00', 'logout'), ev('2026-12-08 09:00:00', 'login')], { until: UNTIL });
    assert.deepEqual(s.map(pick), [['2026-12-08 09:00:00', '2026-12-08 09:00:00', 'logout', 0]]);
  });

  it('超過 24 小時沒有登出 → unknown(結束與時長為空);之後才到的登出不算,下一次登入另開一筆', () => {
    const s = pairSessions(
      [ev('2026-12-07 09:00:00', 'login'), ev('2026-12-08 09:00:01', 'logout'), ev('2026-12-08 10:00:00', 'login'), ev('2026-12-08 11:00:00', 'logout')],
      { until: UNTIL },
    );
    assert.deepEqual(s.map(pick), [
      ['2026-12-07 09:00:00', null, 'unknown', null],
      ['2026-12-08 10:00:00', '2026-12-08 11:00:00', 'logout', 3600],
    ]);
  });

  it('剛好 24 小時的登出仍算;資料涵蓋不到 24 小時的未結束連線 → open,超過 → unknown', () => {
    assert.equal(pairSessions([ev('2026-12-08 09:00:00', 'login'), ev('2026-12-09 09:00:00', 'logout')], { until: UNTIL })[0]!.endReason, 'logout');
    const login = [ev('2026-12-09 09:00:00', 'login')];
    assert.equal(pairSessions(login, { until: tw('2026-12-10 03:00:00') })[0]!.endReason, 'open');
    assert.equal(pairSessions(login, { until: tw('2026-12-09 09:00:00') + MAX_OPEN_MS + 1000 })[0]!.endReason, 'unknown');
  });

  it('一組 = 正規化帳號 + 主機:兩台電腦各一筆;同帳號不同寫法同一台合在一起', () => {
    const s = pairSessions(
      [
        ev('2026-12-08 09:00:00', 'login'),
        ev('2026-12-08 09:05:00', 'login', { machine: 'iPhone-x' }),
        ev('2026-12-08 10:00:00', 'logout', { accountRaw: 'S000001@corp.example.com' }),
        ev('2026-12-08 10:30:00', 'logout', { machine: 'iPhone-x' }),
      ],
      { until: UNTIL },
    );
    assert.deepEqual(s.map((x) => [x.machine, x.endReason, x.durationSec]), [['NB000-S000001', 'logout', 3600], ['iPhone-x', 'logout', 5100]]);
  });

  it('失敗事件、帳號空白、沒有登入的登出(前一天的連線)都不配對', () => {
    const s = pairSessions(
      [ev('2026-12-08 08:00:00', 'logout'), ev('2026-12-08 08:30:00', 'fail'), ev('2026-12-08 08:40:00', 'login', { account: '' }), ev('2026-12-08 09:00:00', 'login'), ev('2026-12-08 09:10:00', 'fail', { eventId: 'gateway-logout', stage: 'logout' })],
      { until: tw('2026-12-08 12:00:00') },
    );
    assert.deepEqual(s.map(pick), [['2026-12-08 09:00:00', null, 'open', null]]);
  });

  it('內網 IP:0.0.0.0、空白不算,取第一個有效值', () => {
    const s = pairSessions([ev('2026-12-08 09:00:00', 'login'), ev('2026-12-08 09:00:05', 'other', { privateIp: '' }), ev('2026-12-08 09:00:06', 'other', { privateIp: '172.16.3.7' }), ev('2026-12-08 10:00:00', 'logout')], { until: UNTIL });
    assert.equal(s[0]!.privateIp, '172.16.3.7');
  });

  it('結果和輸入順序無關(重算同一天結果相同)', () => {
    const events = [
      ev('2026-12-08 09:00:00', 'login'), ev('2026-12-08 09:00:00', 'other', { privateIp: '172.16.3.9' }), ev('2026-12-08 12:00:00', 'login'),
      ev('2026-12-08 12:00:00', 'logout', { description: 'remove previous login' }), ev('2026-12-08 13:00:00', 'logout'),
      ev('2026-12-08 09:30:00', 'login', { machine: 'B' }), ev('2026-12-08 11:30:00', 'logout', { machine: 'B', description: 'user session expired' }),
    ];
    const a = pairSessions(events, { until: UNTIL });
    // 固定的幾種排列(失敗時可重現)
    const perms = [[...events].reverse(), [...events.slice(3), ...events.slice(0, 3)], events.filter((_, i) => i % 2).concat(events.filter((_, i) => !(i % 2)))];
    for (const p of perms) assert.deepEqual(pairSessions(p, { until: UNTIL }), a);
  });
});

describe('VP-2 跨日切分(企劃 §3 第 4 點)', () => {
  it('23:00–01:00 → 前一天 1 小時、當天 1 小時', () => {
    assert.deepEqual(splitByDay(tw('2026-12-07 23:00:00'), tw('2026-12-08 01:00:00')), [
      { day: '2026-12-07', seconds: 3600 },
      { day: '2026-12-08', seconds: 3600 },
    ]);
  });
  it('跨兩天以上;當天內;沒有結束時間回空陣列', () => {
    assert.deepEqual(splitByDay(tw('2026-12-07 22:00:00'), tw('2026-12-09 02:00:00')).map((x) => x.seconds), [7200, 86_400, 7200]);
    assert.deepEqual(splitByDay(tw('2026-12-08 09:00:00'), tw('2026-12-08 10:00:00')), [{ day: '2026-12-08', seconds: 3600 }]);
    assert.deepEqual(splitByDay(tw('2026-12-08 09:00:00'), null), []);
  });
  it('台灣日期換算', () => {
    assert.equal(taipeiDay(tw('2026-12-08 00:00:00')), '2026-12-08');
    assert.equal(taipeiDay(tw('2026-12-07 23:59:59')), '2026-12-07');
    assert.equal(taipeiDayStart('2026-12-08'), tw('2026-12-08 00:00:00'));
  });
});

/* ───────────── 日結排程 ───────────── */

class FakeStore implements VpnSessionStore {
  sessions = new Map<string, VpnSession[]>();
  days = new Map<string, VpnDayRow>();
  calls: string[] = [];
  purged: string[] = [];
  fail = false;
  async replaceDay(day: string, sessions: readonly VpnSession[], status: 'final' | 'partial', ver: number, at: Date) {
    if (this.fail) throw Object.assign(new Error('Connection lost: S000001'), { name: 'ConnectionError' });
    this.calls.push(`replace ${day} ${status}`);
    this.sessions.set(day, [...sessions]);
    this.days.set(day, { day, status, sessionCount: sessions.length, openCount: sessions.filter((s) => s.endReason === 'open').length, pairVersion: ver, error: null, computedAt: at.toISOString() });
  }
  async recordDay(day: string, status: 'failed' | 'nodata', ver: number, error: string, at: Date) {
    this.calls.push(`record ${day} ${status}`);
    const prev = this.days.get(day);
    this.days.set(day, { day, status, sessionCount: prev?.sessionCount ?? 0, openCount: prev?.openCount ?? 0, pairVersion: ver, error, computedAt: at.toISOString() });
  }
  async readDays(from: string, to: string) {
    return [...this.days.values()].filter((d) => d.day >= from && d.day <= to).sort((a, b) => (a.day < b.day ? -1 : 1));
  }
  async purgeBefore(before: string) {
    this.purged.push(before);
    let n = 0;
    for (const d of [...this.sessions.keys()]) if (d < before) (n += this.sessions.get(d)!.length, this.sessions.delete(d));
    return n;
  }
}

function fakeReader(events: GpEvent[], earliest: number | null = events.length ? Math.min(...events.map((e) => e.time)) : null) {
  const r = {
    calls: [] as [number, number][],
    fail: null as Error | null,
    failEvents: null as Error | null,
    async sessionEvents(from: number, to: number) {
      if (r.fail) throw r.fail;
      if (r.failEvents) throw r.failEvents;
      r.calls.push([from, to]);
      return events.filter((e) => e.time >= from && e.time < to);
    },
    async earliest() {
      if (r.fail) throw r.fail;
      return earliest;
    },
  };
  return r satisfies GpReader;
}

const EVENTS = [
  ev('2026-12-07 22:00:00', 'login', { machine: 'A' }), // 前一天登入、12/08 登出:屬於 12/07
  ev('2026-12-08 01:00:00', 'logout', { machine: 'A' }),
  ev('2026-12-08 09:00:00', 'login'),
  ev('2026-12-08 17:00:00', 'logout'),
  ev('2026-12-08 23:00:00', 'login', { machine: 'B' }), // 12/08 登入、12/09 登出
  ev('2026-12-09 01:00:00', 'logout', { machine: 'B' }),
  ev('2026-12-09 09:00:00', 'login', { machine: 'C' }),
];

function svc(nowText: string, events = EVENTS, opts: { ttlDays?: number; keepDays?: number; earliest?: number | null } = {}) {
  const store = new FakeStore();
  const reader = fakeReader(events, opts.earliest !== undefined ? opts.earliest : undefined);
  let now = tw(nowText);
  const logs: { msg: string; o: object }[] = [];
  const s = createVpnSessionService({
    store,
    reader,
    ttlDays: opts.ttlDays ?? 365,
    keepDays: opts.keepDays ?? 1096,
    now: () => now,
    log: { info: (o, msg) => void logs.push({ o, msg }), warn: (o, msg) => void logs.push({ o, msg }) },
    scheduleEnabled: false,
  });
  return { s, store, reader, logs, setNow: (t: string) => void (now = tw(t)) };
}

describe('VP-2 日結:一天的連線', () => {
  it('只寫登入在這一天的連線;讀到 D+1 00:00 + 24 小時(跨日的登出要配得到)', async () => {
    const { s, store, reader } = svc('2026-12-10 09:00:00');
    const r = await s.runDay('2026-12-08');
    assert.deepEqual(r, { day: '2026-12-08', status: 'final', sessions: 2, open: 0 });
    assert.deepEqual(store.sessions.get('2026-12-08')!.map(pick), [
      ['2026-12-08 09:00:00', '2026-12-08 17:00:00', 'logout', 28_800],
      ['2026-12-08 23:00:00', '2026-12-09 01:00:00', 'logout', 7200],
    ]);
    assert.deepEqual(reader.calls, [[tw('2026-12-08 00:00:00'), tw('2026-12-10 00:00:00')]]);
  });

  it('03:00 算前一天:結束後不到 32 小時 → partial(等 FTP 補漏);還沒滿 24 小時的未結束連線 → open', async () => {
    const { s, store } = svc('2026-12-10 03:00:00');
    const r = await s.runDay('2026-12-09');
    assert.deepEqual(r, { day: '2026-12-09', status: 'partial', sessions: 1, open: 1 });
    assert.equal(store.sessions.get('2026-12-09')![0]!.endReason, 'open');
    // 結束後 32 小時以後再算:超過 24 小時仍沒有登出 → unknown,定稿
    const { s: s2, store: st2 } = svc('2026-12-11 09:00:00');
    assert.equal((await s2.runDay('2026-12-09')).status, 'final');
    assert.equal(st2.sessions.get('2026-12-09')![0]!.endReason, 'unknown');
    assert.ok(FINAL_AFTER_MS >= MAX_OPEN_MS);
  });

  it('冪等:同一天重算兩次,結果相同(先刪後寫)', async () => {
    const { s, store } = svc('2026-12-10 09:00:00');
    await s.runDay('2026-12-08');
    const first = store.sessions.get('2026-12-08');
    await s.runDay('2026-12-08');
    assert.deepEqual(store.sessions.get('2026-12-08'), first);
  });

  it('沒有資料或早於最早資料 → nodata(不寫連線紀錄)', async () => {
    const a = svc('2026-12-10 09:00:00', [], { earliest: null });
    assert.equal((await a.s.runDay('2026-12-08')).status, 'nodata');
    const b = svc('2026-12-10 09:00:00', EVENTS, { earliest: tw('2026-12-09 00:00:00') });
    assert.equal((await b.s.runDay('2026-12-08')).status, 'nodata');
    assert.deepEqual(b.store.calls, ['record 2026-12-08 nodata']);
  });

  it('ClickHouse 或資料庫失敗 → failed(錯誤只留分類,不帶原文)', async () => {
    const a = svc('2026-12-10 09:00:00');
    a.reader.fail = new ClickHouseError('Code: 241. Memory limit exceeded: S000001', 241, 500);
    const r = await a.s.runDay('2026-12-08');
    assert.equal(r.status, 'failed');
    assert.equal(a.store.days.get('2026-12-08')!.error, 'ClickHouse 查詢失敗(code 241)');
    assert.ok(!JSON.stringify(a.logs).includes('S000001'));
    const b = svc('2026-12-10 09:00:00');
    b.store.fail = true;
    assert.equal((await b.s.runDay('2026-12-08')).error, '資料庫錯誤(ConnectionError)');
  });

  it('還沒結束的日子、超過保留期限的日子不算', async () => {
    const { s } = svc('2026-12-10 09:00:00', EVENTS, { ttlDays: 3 });
    await assert.rejects(s.runDay('2026-12-10'), /還沒結束/);
    await assert.rejects(s.runDay('2026-12-06'), /保留期限/);
    await assert.rejects(s.runDay('2026/12/08'), /YYYY-MM-DD/);
    assert.equal((await s.runDay('2026-12-08')).status, 'final');
  });

  it('vpnErrText 分類', () => {
    assert.equal(vpnErrText(new ClickHouseError('x', undefined, undefined)), 'ClickHouse 查詢失敗');
    assert.equal(vpnErrText(Object.assign(new Error('x'), { name: 'RequestError' })), '資料庫錯誤(RequestError)');
    assert.equal(vpnErrText(new TypeError('S000001')), '日結失敗(TypeError)');
  });
});

describe('VP-2 日結排程:補還沒定稿的日子(可中斷續跑)', () => {
  it('03:00 之前不算昨天;03:00 之後算;新的日子先算', async () => {
    const before = svc('2026-12-09 02:59:00');
    assert.deepEqual((await before.s.catchUp()).map((x) => x.day), ['2026-12-07']);
    const after = svc('2026-12-09 03:00:00');
    assert.deepEqual((await after.s.catchUp()).map((x) => x.day), ['2026-12-08', '2026-12-07']);
  });

  it('final 與 nodata 不重算;partial、沒算過的會算;failed 3 小時後才重試(中斷後下一次續跑)', async () => {
    const { s, store, setNow } = svc('2026-12-09 03:00:00');
    await s.catchUp();
    assert.equal(store.days.get('2026-12-07')!.status, 'partial');
    store.calls = [];
    setNow('2026-12-10 09:00:00');
    await s.catchUp();
    assert.deepEqual(store.calls, ['replace 2026-12-09 partial', 'replace 2026-12-08 final', 'replace 2026-12-07 final']);
    store.calls = [];
    setNow('2026-12-10 10:00:00');
    await s.catchUp();
    assert.deepEqual(store.calls, ['replace 2026-12-09 partial']);
    store.days.set('2026-12-08', { ...store.days.get('2026-12-08')!, status: 'failed', computedAt: new Date(tw('2026-12-10 09:30:00')).toISOString() });
    store.calls = [];
    await s.catchUp();
    assert.deepEqual(store.calls, ['replace 2026-12-09 partial'], '失敗不到 3 小時不重試');
    setNow('2026-12-10 12:31:00');
    store.calls = [];
    await s.catchUp();
    assert.deepEqual(store.calls, ['replace 2026-12-09 partial', 'replace 2026-12-08 final']);
    assert.equal(FAILED_RETRY_MS, 3 * HOUR);
  });

  it('從表內最早資料那天開始;保留期限外的日子不算;一次最多 DAYS_PER_RUN 天(新的先算)', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ev(taipeiText(tw('2026-11-01 09:00:00') + i * DAY), 'login'));
    const a = svc('2026-12-15 04:00:00', many, { ttlDays: 365 });
    const r = await a.s.catchUp();
    assert.equal(r.length, DAYS_PER_RUN);
    assert.equal(r[0]!.day, '2026-12-14');
    const b = svc('2026-12-15 04:00:00', many, { ttlDays: 3 });
    assert.deepEqual((await b.s.catchUp()).map((x) => x.day), ['2026-12-14', '2026-12-13']);
  });

  it('不早於保留年限(已刪的日子不從 ClickHouse 重算寫回)', async () => {
    const old = [ev('2023-01-02 09:00:00', 'login')];
    const { s } = svc('2026-12-15 04:00:00', old, { ttlDays: 3000, keepDays: 1096 });
    const days = (await s.catchUp()).map((x) => x.day);
    const bound = taipeiDay(tw('2026-12-15 00:00:00') - 1096 * DAY);
    assert.ok(days.length > 0 && days.every((d) => d >= bound), days.at(-1));
  });

  it('沒有資料:不做事', async () => {
    const { s, store } = svc('2026-12-09 04:00:00', [], { earliest: null });
    assert.deepEqual(await s.catchUp(), []);
    assert.deepEqual(store.calls, []);
  });

  it('服務停止造成的中斷:不記 failed、往外拋(下次續跑)', async () => {
    const { s, store, reader } = svc('2026-12-10 09:00:00');
    const ctl = new AbortController();
    ctl.abort();
    reader.fail = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await assert.rejects(s.runDay('2026-12-08', ctl.signal), /aborted/);
    assert.deepEqual(store.calls, []);
  });

  it('保留年限:刪除早於今天 − keepDays 的紀錄;ClickHouse 無法使用時排程仍照刪(同一天只刪一次)', async () => {
    const { s, store, reader, logs } = svc('2026-12-09 04:00:00', EVENTS, { keepDays: 1096 });
    reader.fail = new ClickHouseError('ClickHouse 連線失敗:ECONNREFUSED', undefined, undefined);
    await s.runOnce();
    assert.deepEqual(store.purged, [taipeiDay(tw('2026-12-09 00:00:00') - 1096 * DAY)]);
    assert.ok(logs.some((l) => /日結檢查失敗/.test(l.msg)));
    await s.runOnce();
    assert.equal(store.purged.length, 1);
  });

  it('VP-6 #3: catchUp 同一天連續失敗採指數退避,達上限(5 次)後今日停止重試並記 log,手動 runDay 或隔天可再試', async () => {
    assert.equal(MAX_DAY_RETRIES, 5);
    assert.equal(failedBackoffMs(1), 3 * HOUR);
    assert.equal(failedBackoffMs(2), 6 * HOUR);
    assert.equal(failedBackoffMs(3), 12 * HOUR);
    assert.equal(failedBackoffMs(4), 24 * HOUR);
    assert.equal(failedBackoffMs(5), 24 * HOUR);

    const { s, store, reader, logs, setNow } = svc('2026-12-10 04:00:00', [ev('2026-12-08 09:00:00', 'login')]);
    // 讓 2026-12-09 先定稿或不存在,只鎖定 2026-12-08 連續失敗
    store.days.set('2026-12-09', { day: '2026-12-09', status: 'final', sessionCount: 0, openCount: 0, pairVersion: 1, error: null, computedAt: new Date(tw('2026-12-10 03:00:00')).toISOString() });
    reader.failEvents = new ClickHouseError('ClickHouse timeout', 504, undefined);

    // 第 1 次失敗(04:00) → 退避 3h
    setNow('2026-12-10 04:00:00');
    const r1 = await s.runDay('2026-12-08');
    assert.equal(r1.status, 'failed');

    // 2.5h 後 catchUp 不應重試
    setNow('2026-12-10 06:30:00');
    assert.deepEqual(await s.catchUp(), []);

    // 3.1h 後 catchUp 第 2 次嘗試失敗 → 退避升至 6h
    setNow('2026-12-10 07:10:00');
    assert.deepEqual(await s.catchUp(), [{ day: '2026-12-08', status: 'failed' }]);

    // 再過 4h(未滿 6h)不應重試
    setNow('2026-12-10 11:10:00');
    assert.deepEqual(await s.catchUp(), []);

    // 再過 6.1h 後第 3 次嘗試失敗
    setNow('2026-12-10 13:20:00');
    assert.deepEqual(await s.catchUp(), [{ day: '2026-12-08', status: 'failed' }]);

    // 模擬第 4、5 次連續失敗達上限(同一天 2026-12-10)
    setNow('2026-12-10 14:00:00');
    await s.runDay('2026-12-08');
    setNow('2026-12-10 15:00:00');
    const r5 = await s.runDay('2026-12-08');
    assert.equal(r5.status, 'failed');
    assert.match(r5.error ?? '', /連續失敗 5 次達上限/);
    assert.ok(logs.some((l) => /連續失敗達上限/.test(l.msg)));

    // 同一天即使過了 8 小時,catchUp 仍不再重試
    setNow('2026-12-10 23:30:00');
    assert.deepEqual(await s.catchUp(), []);

    // 隔天(2026-12-11)自動重置並恢復重試;若 ClickHouse 恢復則成功定稿
    reader.failEvents = null;
    store.days.set('2026-12-10', { day: '2026-12-10', status: 'final', sessionCount: 0, openCount: 0, pairVersion: 1, error: null, computedAt: new Date(tw('2026-12-11 03:00:00')).toISOString() });
    setNow('2026-12-11 04:00:00');
    const nextDayRes = await s.catchUp();
    assert.deepEqual(nextDayRes, [{ day: '2026-12-08', status: 'final' }]);
  });
});

describe('VP-2 設定', () => {
  const base = { SERVICE_CODE: 'netops-api', GW_BASE_URL: 'https://gw.example', GW_ENV: 'dev' };
  it('NETOPS_TTL_GP_DAYS(正式區 365、其他 3)、NETOPS_VPN_SESSION_KEEP_DAYS(預設與下限 1096)', () => {
    assert.deepEqual(loadConfig(base).vpn, { gpTtlDays: 3, keepDays: 1096 });
    assert.deepEqual(loadConfig({ ...base, NETOPS_TTL_GP_DAYS: '30', NETOPS_VPN_SESSION_KEEP_DAYS: '1830' }).vpn, { gpTtlDays: 30, keepDays: 1830 });
    assert.throws(() => loadConfig({ ...base, NETOPS_VPN_SESSION_KEEP_DAYS: '1095' }), /NETOPS_VPN_SESSION_KEEP_DAYS/);
  });
  it('ClickHouse 保留天數要小於連線紀錄保留天數(否則已刪的日子會被重算寫回)', () => {
    assert.throws(() => loadConfig({ ...base, NETOPS_TTL_GP_DAYS: '1096' }), /必須小於/);
  });
});
