/**
 * AV-1 SmartIT / NaNa → IP 對照表比對(AD-VIZ-PLAN §4.2):只用假資料,不連真實資料庫
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadSmartIt } from '../../src/config.js';
import { SmartItDbError, type SmartItSource } from '../../src/infra/mssql/smartit.js';
import { nextRunMs } from '../../src/modules/ip-names/smartit-sync.js';
import { createTestApp, waitFor, type TestApp } from '../helpers.js';
import type { IpNameEntry } from '../../src/modules/ip-names/core.js';
import { auditToIso, compareSmartIt, indexPeople, isLive, isNewerSeen, type NanaPerson, type SmartItRow } from '../../src/modules/ip-names/smartit.js';

const row = (ip: string, userid: string, auditDate: string, extra: Partial<SmartItRow> = {}): SmartItRow => ({ computername: `PC-${ip.split('.').pop()}`, userid, ip, auditDate, isdelete: 0, ...extra });
const person = (employeeId: string, name: string, deptCode: string, deptName: string): NanaPerson => ({ employeeId, name, deptCode, deptName });
const entry = (ip: string, extra: Partial<IpNameEntry> = {}): IpNameEntry => ({
  id: `id-${ip}`,
  ip,
  name: '',
  department: '',
  device: '',
  deviceType: '',
  note: '',
  employeeId: '',
  deptCode: '',
  source: 'manual',
  lastSeenAt: null,
  updatedAt: 't0',
  updatedBy: 'x',
  ...extra,
});
const stamp = { at: '2026-12-02T07:00:00.000Z', by: 'SmartIT 比對', newId: () => 'new' };

describe('SmartIT 欄位轉換', () => {
  it('isdelete:NULL / 空白 / 0 為有效,其他為刪除', () => {
    for (const v of [null, '', '0', 0, false, ' 0 ']) assert.equal(isLive(v), true, String(v));
    for (const v of ['1', 1, true, '2', 'Y']) assert.equal(isLive(v), false, String(v));
  });

  it('audit_date(台灣時間 yyyyMMddHHmmss)→ ISO 8601 +08:00;格式或日期不對回 null', () => {
    assert.equal(auditToIso('20261201091934'), '2026-12-01T09:19:34+08:00');
    for (const bad of ['2026120109193', '2026-12-01 09:19:34', '20260230120000', '20261201250000', '', null]) assert.equal(auditToIso(bad), null, String(bad));
  });

  it('isNewerSeen:原值沒有或無法解析視為較新;相同或較舊不算', () => {
    const at = '2026-12-01T09:19:34+08:00';
    assert.equal(isNewerSeen(at, null), true);
    assert.equal(isNewerSeen(at, 'bad'), true);
    assert.equal(isNewerSeen(at, '2026-11-30T00:00:00+08:00'), true);
    assert.equal(isNewerSeen(at, at), false);
    assert.equal(isNewerSeen(at, '2026-12-01T02:00:00Z'), false, '不同時區表示也以時間比較');
  });

  it('NaNa 多個主要部門取部門代號最小的,並記下', () => {
    const { byId, multi } = indexPeople([person('s101027', '李淑真', 'S1720', '品保課'), person('S101027', '李淑真', 'S1710', '人資課'), person('S112009', '王小明', 'S1800', '資訊課')]);
    assert.equal(byId.get('S101027')!.deptCode, 'S1710');
    assert.deepEqual([...multi], ['S101027']);
  });
});

describe('compareSmartIt', () => {
  const people = [person('S101027', '李淑真', 'S1710', '人資課'), person('GV112001', '陳兼職', 'G2000', '業務部'), person('S112009', '王小明', 'S1800', '資訊課')];

  it('新 IP 提議新增(source smartit、lastSeenAt = 回報時間);已刪除的列不用', () => {
    const r = compareSmartIt([], [row('10.1.1.5', 'gsmc\\s101027', '20261201091934'), row('10.1.1.9', 'S112009', '20261201091934', { isdelete: '1' })], people, stamp);
    assert.deepEqual(r.stats, { rows: 2, live: 1, ips: 1, proposed: 1 });
    assert.deepEqual(r.added, [
      { ip: '10.1.1.5', employeeId: 'S101027', name: '李淑真', deptCode: 'S1710', department: '人資課', device: 'PC-5', deviceType: '', note: '', id: 'new', source: 'smartit', lastSeenAt: '2026-12-01T09:19:34+08:00', updatedAt: stamp.at, updatedBy: stamp.by },
    ]);
    assert.deepEqual(r.changed, []);
  });

  it('IP 相同內容不同 → 覆蓋(原本 → 新值),保留設備類型與備註;人工建立的列警告;只有回報時間不同不算變更', () => {
    const cur = [
      entry('10.1.1.5', { name: 's101027(李淑真)', department: 'S1710(人資課)', deviceType: '筆電', note: '三樓' }),
      entry('10.1.1.6', { employeeId: 'S112009', name: '王小明', deptCode: 'S1800', department: '資訊課', device: 'PC-6', source: 'smartit', lastSeenAt: '2026-11-01T00:00:00+08:00' }),
      entry('10.9.9.9', { name: '印表機' }),
    ];
    const r = compareSmartIt(cur, [row('10.1.1.5', 'S101027', '20261201091934'), row('10.1.1.6', 'S112009', '20261201091934')], people, stamp);
    assert.equal(r.unchanged, 1);
    assert.deepEqual(r.touched, [{ ip: '10.1.1.6', lastSeenAt: '2026-12-01T09:19:34+08:00' }], '只有回報時間較新 → 直接更新時間');
    assert.equal(r.changed.length, 1);
    const c = r.changed[0]!;
    assert.deepEqual(c.fields, ['employeeId', 'name', 'deptCode', 'department', 'device']);
    assert.equal(c.before.name, 's101027(李淑真)');
    assert.deepEqual([c.after.name, c.after.department, c.after.deviceType, c.after.note, c.after.id, c.after.source], ['李淑真', '人資課', '筆電', '三樓', 'id-10.1.1.5', 'smartit']);
    assert.deepEqual(r.warnings.map((w) => [w.kind, w.ip]), [['overwrite-manual', '10.1.1.5']]);
    assert.ok(!r.added.some((e) => e.ip === '10.9.9.9') && !r.changed.some((x) => x.before.ip === '10.9.9.9'), '對照表有、SmartIT 沒有的不動');
  });

  it('只有回報時間不同:較新才更新時間(不進待確認);時間與內容都不同仍進待確認', () => {
    const same = { employeeId: 'S112009', name: '王小明', deptCode: 'S1800', department: '資訊課', source: 'smartit' as const };
    const cur = [
      entry('10.1.1.6', { ...same, device: 'PC-6', lastSeenAt: '2026-11-01T00:00:00+08:00' }),
      entry('10.1.1.7', { ...same, device: 'PC-7', lastSeenAt: null }),
      entry('10.1.1.8', { ...same, device: 'PC-8', lastSeenAt: '2026-12-31T00:00:00+08:00' }),
      entry('10.1.1.9', { ...same, device: 'OLD-PC', lastSeenAt: '2026-11-01T00:00:00+08:00' }),
    ];
    const rows = ['10.1.1.6', '10.1.1.7', '10.1.1.8', '10.1.1.9'].map((ip) => row(ip, 'S112009', '20261201091934'));
    const r = compareSmartIt(cur, rows, people, stamp);
    assert.deepEqual(r.touched, [
      { ip: '10.1.1.6', lastSeenAt: '2026-12-01T09:19:34+08:00' },
      { ip: '10.1.1.7', lastSeenAt: '2026-12-01T09:19:34+08:00' },
    ], '較舊的回報時間(10.1.1.8)不更新');
    assert.equal(r.unchanged, 3);
    assert.deepEqual(r.added, []);
    assert.equal(r.changed.length, 1);
    assert.deepEqual([r.changed[0]!.before.ip, r.changed[0]!.fields, r.changed[0]!.after.lastSeenAt], ['10.1.1.9', ['device'], '2026-12-01T09:19:34+08:00']);
    assert.ok(!r.touched.some((x) => x.ip === '10.1.1.9'), '內容不同的不自動更新時間');
    assert.equal(r.stats.proposed, 1);
    // 內容不同但 SmartIT 回報時間較舊:確認後回報時間不倒退
    const r2 = compareSmartIt([entry('10.1.1.9', { ...same, device: 'OLD-PC', lastSeenAt: '2026-12-31T00:00:00+08:00' })], [row('10.1.1.9', 'S112009', '20261201091934')], people, stamp);
    assert.equal(r2.changed[0]!.after.lastSeenAt, '2026-12-31T00:00:00+08:00');
  });

  it('同 IP 多列取最後回報;UserID 不同列警告', () => {
    const r = compareSmartIt([], [row('10.1.1.5', 'S112009', '20261130080000'), row('10.1.1.5', 'S101027', '20261201091934'), row('10.1.1.5', 'S112009', '20261129080000', { isdelete: 1 })], people, stamp);
    assert.equal(r.added[0]!.employeeId, 'S101027');
    assert.deepEqual(r.warnings.map((w) => w.kind), ['ip-conflict']);
    assert.equal(r.stats.ips, 1);
  });

  it('兩個字母的工號可用;非工號格式、NaNa 查不到只警告不提議;警告不含姓名與部門', () => {
    const r = compareSmartIt(
      [],
      [row('10.1.1.1', 'gv112001', '20261201091934'), row('10.1.1.2', 'administrator', '20261201091934'), row('10.1.1.3', 'S999999', '20261201091934'), row('10.1.1.4', 'PC-01$', '20261201091934')],
      people,
      stamp,
    );
    assert.deepEqual(r.added.map((e) => [e.ip, e.employeeId]), [['10.1.1.1', 'GV112001']]);
    assert.deepEqual(r.warnings.map((w) => [w.kind, w.ip, w.account]), [
      ['not-employee', '10.1.1.2', 'ADMINISTRATOR'],
      ['not-in-nana', '10.1.1.3', 'S999999'],
      ['not-employee', '10.1.1.4', 'PC-01$'],
    ]);
    const text = JSON.stringify(r.warnings);
    for (const s of ['李淑真', '人資課', '陳兼職', '業務部']) assert.ok(!text.includes(s), s);
  });

  it('IP 或回報時間不對略過並警告;網段 / IPv6 不接受;多部門只警告一次', () => {
    const multi = [...people, person('S101027', '李淑真', 'S1720', '品保課')];
    const r = compareSmartIt(
      [],
      [row('10.1.1.999', 'S101027', '20261201091934'), row('10.1.2.0/24', 'S101027', '20261201091934'), row('fe80::1', 'S101027', '20261201091934'), row('10.1.1.7', 'S101027', 'x'), row('10.1.1.8', 'S101027', '20261201091934'), row('10.1.1.9', 'S101027', '20261201091934')],
      multi,
      stamp,
    );
    assert.deepEqual(r.warnings.map((w) => w.kind), ['invalid-ip', 'invalid-ip', 'invalid-ip', 'invalid-time', 'multi-dept']);
    assert.deepEqual(r.added.map((e) => [e.ip, e.deptCode]), [['10.1.1.8', 'S1710'], ['10.1.1.9', 'S1710']]);
  });

  it('過長的欄位截斷;換行改空白', () => {
    const r = compareSmartIt([], [row('10.1.1.5', 'S101027', '20261201091934', { computername: `A\nB${'x'.repeat(200)}` })], [person('S101027', 'N'.repeat(80), 'S1710', '人資課')], stamp);
    assert.equal(r.added[0]!.name.length, 50);
    assert.equal(r.added[0]!.device.length, 100);
    assert.ok(r.added[0]!.device.startsWith('A B'));
  });
});

describe('nextRunMs', () => {
  it('下一次台灣時間整點', () => {
    // 2026-12-01 06:30 台灣 → 當天 07:00
    assert.equal(new Date(nextRunMs(Date.parse('2026-12-01T06:30:00+08:00'), 7)).toISOString(), '2026-11-30T23:00:00.000Z');
    // 剛好 07:00 或之後 → 隔天
    assert.equal(new Date(nextRunMs(Date.parse('2026-12-01T07:00:00+08:00'), 7)).toISOString(), '2026-12-01T23:00:00.000Z');
    assert.equal(new Date(nextRunMs(Date.parse('2026-12-01T23:59:00+08:00'), 0)).toISOString(), '2026-12-01T16:00:00.000Z');
  });
});

describe('SmartIT 比對 API', () => {
  const people = [person('S101027', '李淑真', 'S1710', '人資課'), person('S112009', '王小明', 'S1800', '資訊課')];
  let rows: SmartItRow[] = [];
  let fail: Error | null = null;
  let calls = 0;
  const source: SmartItSource = {
    async fetch() {
      calls++;
      if (fail) throw fail;
      return { rows, people };
    },
  };
  let t: TestApp;
  const logs: string[] = [];
  before(async () => {
    t = await createTestApp({ smartit: { source, syncHour: -1, cooldownMs: 0 }, env: { LOG_LEVEL: 'trace' }, logStream: { write: (m: string) => void logs.push(m) } });
  });
  after(async () => t.close());

  it('OpenAPI:5 支 API 沿用對照表權限、稽核 meta', async () => {
    const doc = (await t.app.inject('/openapi.json')).json();
    const ops = Object.entries(doc.paths as Record<string, Record<string, Record<string, unknown>>>)
      .filter(([p]) => p.startsWith('/v1/ip-name-smartit'))
      .flatMap(([p, m]) => Object.entries(m).map(([verb, op]) => ({ p, verb, op })));
    assert.equal(ops.length, 5);
    for (const { p, verb, op } of ops) {
      assert.equal(op['x-permission'], verb === 'get' ? 'netops.ip-name.read' : 'netops.ip-name.write', `${verb} ${p}`);
      assert.equal(op['x-audit-level'], 'meta', `${verb} ${p}`);
    }
  });

  it('比對 → 待確認(不寫入)→ 只確認勾選的 IP;對照表有、SmartIT 沒有的不刪', async () => {
    await t.call({ method: 'POST', url: '/v1/ip-names', payload: { ip: '10.1.1.5', name: 's101027(李淑真)', department: 'S1710(人資課)' } });
    await t.call({ method: 'POST', url: '/v1/ip-names', payload: { ip: '10.9.9.9', name: '印表機' } });
    rows = [row('10.1.1.5', 'GSMC\\s101027', '20261201091934'), row('10.1.1.6', 'S112009', '20261201091934'), row('10.1.1.7', 'S101027', '20261201091934'), row('10.1.1.8', 'shared', '20261201091934')];
    assert.equal((await t.call({ method: 'GET', url: '/v1/ip-name-smartit-pending' })).json().code, 'NETOPS_SMARTIT_PENDING_NOT_FOUND');
    const r = await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' });
    assert.equal(r.statusCode, 202, r.body);
    await waitFor(async () => !(await t.call({ url: '/v1/ip-name-smartit-status' })).json().running);
    const st = (await t.call({ url: '/v1/ip-name-smartit-status' })).json();
    assert.equal(st.enabled, true);
    assert.equal(st.lastError, null);
    assert.ok(st.lastSuccessAt);
    // 10.1.1.8 shared(非工號)可勾選只寫電腦名稱(optional,AC-09)
    assert.deepEqual(st.pending.counts, { added: 2, changed: 1, unchanged: 0, touched: 0, warnings: 2, optional: 1 });
    assert.equal(st.pending.stale, false);
    const p = (await t.call({ url: '/v1/ip-name-smartit-pending' })).json();
    assert.deepEqual(p.added.map((e: IpNameEntry) => e.ip), ['10.1.1.6', '10.1.1.7']);
    assert.equal(p.changed[0].before.name, 's101027(李淑真)');
    assert.equal(p.changed[0].after.name, '李淑真');
    assert.deepEqual(p.warnings.map((w: { kind: string }) => w.kind).sort(), ['not-employee', 'overwrite-manual']);
    assert.equal((await t.call({ url: '/v1/ip-names' })).json().total, 2, '比對不寫入');
    // 勾選不在清單裡的 IP → 400
    assert.equal((await t.call({ method: 'POST', url: `/v1/ip-name-smartit-pending/${p.id}/confirm`, payload: { ips: ['10.9.9.9'] } })).statusCode, 400);
    const ok = await t.call({ method: 'POST', url: `/v1/ip-name-smartit-pending/${p.id}/confirm`, payload: { ips: ['10.1.1.5', '10.1.1.6'] } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json(), { added: 1, changed: 1, skipped: 1, optional: 0, optionalSkipped: 1, total: 3 });
    const items = (await t.call({ url: '/v1/ip-names' })).json().items;
    assert.deepEqual(items.map((e: IpNameEntry) => [e.ip, e.employeeId, e.source, e.updatedBy]), [
      ['10.1.1.5', 'S101027', 'smartit', 'S112009 測試S112009'],
      ['10.1.1.6', 'S112009', 'smartit', 'S112009 測試S112009'],
      ['10.9.9.9', '', 'manual', 'S112009 測試S112009'],
    ]);
    assert.equal(items[0].lastSeenAt, '2026-12-01T09:19:34+08:00');
    assert.equal((await t.call({ url: '/v1/ip-name-smartit-status' })).json().pending, null, '確認後清除');
  });

  it('比對後對照表被改過 → 409 並清除;取消冪等;沒有差異時不留待確認', async () => {
    const run = async () => {
      await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' });
      await waitFor(async () => !(await t.call({ url: '/v1/ip-name-smartit-status' })).json().running);
    };
    await run();
    const p = (await t.call({ url: '/v1/ip-name-smartit-pending' })).json();
    assert.deepEqual(p.added.map((e: IpNameEntry) => e.ip), ['10.1.1.7']);
    await t.call({ method: 'POST', url: '/v1/ip-names', payload: { ip: '10.2.2.2', name: '新同仁' } });
    assert.equal((await t.call({ url: '/v1/ip-name-smartit-pending' })).json().stale, true);
    assert.equal((await t.call({ method: 'POST', url: `/v1/ip-name-smartit-pending/${p.id}/confirm` })).json().code, 'NETOPS_SMARTIT_STALE');
    assert.equal((await t.call({ url: '/v1/ip-name-smartit-pending' })).statusCode, 404);
    await run();
    const p2 = (await t.call({ url: '/v1/ip-name-smartit-pending' })).json();
    assert.equal((await t.call({ method: 'DELETE', url: `/v1/ip-name-smartit-pending/${p2.id}` })).statusCode, 204);
    assert.equal((await t.call({ method: 'DELETE', url: `/v1/ip-name-smartit-pending/${p2.id}` })).statusCode, 204);
    assert.equal((await t.call({ method: 'POST', url: `/v1/ip-name-smartit-pending/${p2.id}/confirm` })).statusCode, 404);
    rows = rows.filter((r) => r.ip !== '10.1.1.7');
    await run();
    // 沒有新增 / 覆蓋時,只剩可勾選的警告列(10.1.1.8 非工號帳號,AC-09)仍留待確認;連這個也沒有時才不留
    assert.deepEqual((await t.call({ url: '/v1/ip-name-smartit-status' })).json().pending.counts, { added: 0, changed: 0, unchanged: 2, touched: 0, warnings: 1, optional: 1 });
    rows = rows.filter((r) => r.ip !== '10.1.1.8');
    await run();
    assert.equal((await t.call({ url: '/v1/ip-name-smartit-status' })).json().pending, null);
    rows.push(row('10.1.1.8', 'shared', '20261201091934'));
  });

  it('只有回報時間較新:比對時直接更新 lastSeenAt,不進待確認、不改其他欄位與修改人', async () => {
    const run = async () => {
      await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' });
      await waitFor(async () => !(await t.call({ url: '/v1/ip-name-smartit-status' })).json().running);
    };
    const get = async () => (await t.call({ url: '/v1/ip-names' })).json().items.find((e: IpNameEntry) => e.ip === '10.1.1.6') as IpNameEntry;
    const old = await get();
    assert.equal(old.lastSeenAt, '2026-12-01T09:19:34+08:00');
    rows = rows.map((r) => (r.ip === '10.1.1.6' ? { ...r, auditDate: '20261202080000' } : r));
    await run();
    const now = await get();
    assert.equal(now.lastSeenAt, '2026-12-02T08:00:00+08:00');
    assert.deepEqual({ ...now, lastSeenAt: null }, { ...old, lastSeenAt: null }, '其他欄位(含修改時間、修改人)不變');
    const st = (await t.call({ url: '/v1/ip-name-smartit-status' })).json();
    // 只有時間不同不進待確認(待確認只剩可勾選的非工號警告列 10.1.1.8,AC-09)
    assert.equal(st.pending.counts.changed, 0, '只有時間不同不進待確認');
    assert.equal(st.pending.counts.added, 0);
    assert.equal(st.pending.counts.optional, 1);
    assert.equal(st.lastResult.counts.touched, 1, '沒有待確認時狀態仍有自動更新筆數');
    // 時間與內容都不同:時間不自動更新,進待確認
    rows = rows.map((r) => (r.ip === '10.1.1.6' ? { ...r, auditDate: '20261203080000', computername: 'NEW-PC' } : r));
    await run();
    assert.equal((await get()).lastSeenAt, '2026-12-02T08:00:00+08:00');
    const p = (await t.call({ url: '/v1/ip-name-smartit-pending' })).json();
    assert.equal(p.stale, false, '自動更新時間後的版本是待確認的基準');
    assert.deepEqual(p.changed.map((c: { after: IpNameEntry }) => [c.after.ip, c.after.device, c.after.lastSeenAt]), [['10.1.1.6', 'NEW-PC', '2026-12-03T08:00:00+08:00']]);
    await t.call({ method: 'DELETE', url: `/v1/ip-name-smartit-pending/${p.id}` });
    rows = rows.map((r) => (r.ip === '10.1.1.6' ? { ...r, computername: 'PC-6' } : r));
  });

  it('連線失敗:狀態有錯誤、保留最後成功時間,對照表照常可用;日誌不含個資與原始錯誤', async () => {
    const before = (await t.call({ url: '/v1/ip-name-smartit-status' })).json().lastSuccessAt;
    fail = new SmartItDbError('login', 'SmartIT 資料庫登入失敗(帳號、密碼或權限)', { cause: new Error('Login failed for user netops_reader secret-detail') });
    await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' });
    await waitFor(async () => !(await t.call({ url: '/v1/ip-name-smartit-status' })).json().running);
    const st = (await t.call({ url: '/v1/ip-name-smartit-status' })).json();
    assert.equal(st.lastError.code, 'NETOPS_SMARTIT_UNAVAILABLE');
    assert.equal(st.lastSuccessAt, before);
    assert.equal((await t.call({ url: '/v1/ip-names' })).statusCode, 200);
    fail = null;
    const text = logs.join('');
    for (const s of ['李淑真', '王小明', '人資課', 'secret-detail', 'netops_reader']) assert.ok(!text.includes(s), `日誌含:${s}`);
    assert.ok(calls >= 4);
  });
});

describe('SmartIT 立即比對冷卻', () => {
  it('上一次比對結束 60 秒內再按「立即比對」→ 429 NETOPS_SMARTIT_TOO_SOON;過了冷卻可再比對', async () => {
    let ms = Date.parse('2026-12-02T00:00:00Z');
    const source: SmartItSource = { fetch: async () => ({ rows: [], people: [] }) };
    const t = await createTestApp({ smartit: { source, syncHour: -1, now: () => ms } });
    try {
      assert.equal((await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' })).statusCode, 202);
      await waitFor(async () => !(await t.call({ url: '/v1/ip-name-smartit-status' })).json().running);
      ms += 30_000;
      const r = await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' });
      assert.equal(r.statusCode, 429, r.body);
      assert.equal(r.json().code, 'NETOPS_SMARTIT_TOO_SOON');
      ms += 31_000;
      assert.equal((await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' })).statusCode, 202);
    } finally {
      await t.close();
    }
  });
});

describe('SmartIT 未啟用', () => {
  it('沒有 SMARTIT_DB_HOST:狀態 enabled false、比對 503;對照表照常', async () => {
    const t = await createTestApp();
    try {
      assert.equal((await t.call({ url: '/v1/ip-name-smartit-status' })).json().enabled, false);
      assert.equal((await t.call({ method: 'POST', url: '/v1/ip-name-smartit-comparisons' })).json().code, 'NETOPS_SMARTIT_DISABLED');
      assert.equal((await t.call({ url: '/v1/ip-names' })).statusCode, 200);
    } finally {
      await t.close();
    }
  });

  it('設定:有主機但沒有密碼檔 → 關閉並提醒,不讓啟動失敗;正式區明文密碼啟動失敗', () => {
    const w: string[] = [];
    assert.equal(loadSmartIt({ SMARTIT_DB_HOST: '10.0.0.1', SMARTIT_DB_USER: 'u', SMARTIT_DB_PASSWORD_FILE: '/no/such/file' }, 'prod', w), null);
    assert.match(w[0]!, /SmartIT 比對未啟用/);
    assert.equal(loadSmartIt({ SMARTIT_DB_HOST: '10.0.0.1', SMARTIT_DB_USER: 'u' }, 'test', w), null);
    assert.equal(loadSmartIt({}, 'prod', w), null);
    assert.throws(() => loadSmartIt({ SMARTIT_DB_HOST: '10.0.0.1', SMARTIT_DB_USER: 'u', SMARTIT_DB_PASSWORD: 'p' }, 'prod', []), /SMARTIT_DB_PASSWORD_FILE/);
    const c = loadSmartIt({ SMARTIT_DB_HOST: '10.0.0.1', SMARTIT_DB_USER: 'u', SMARTIT_DB_PASSWORD: 'p' }, 'dev', []);
    assert.deepEqual([c?.db.port, c?.db.smartitDb, c?.db.nanaDb, c?.db.encrypt, c?.db.trustServerCertificate, c?.syncHour], [1433, 'SmartIT', 'NaNa', true, true, 7]);
  });

  it('設定:正式區沒設主機但有明文密碼也啟動失敗;不驗證憑證或不加密時寫啟動提醒(不含密碼)', () => {
    assert.throws(() => loadSmartIt({ SMARTIT_DB_PASSWORD: 'p' }, 'prod', []), /SMARTIT_DB_PASSWORD_FILE/);
    assert.equal(loadSmartIt({ SMARTIT_DB_PASSWORD: 'p' }, 'test', []), null);
    const base = { SMARTIT_DB_HOST: '10.0.0.1', SMARTIT_DB_USER: 'u', SMARTIT_DB_PASSWORD: 'secret-pw' };
    const w1: string[] = [];
    assert.ok(loadSmartIt(base, 'dev', w1));
    assert.equal(w1.length, 1);
    assert.match(w1[0]!, /SMARTIT_DB_TRUST_SERVER_CERT=1/);
    const w2: string[] = [];
    assert.equal(loadSmartIt({ ...base, SMARTIT_DB_ENCRYPT: '0' }, 'dev', w2)?.db.encrypt, false);
    assert.match(w2[0]!, /SMARTIT_DB_ENCRYPT=0/);
    assert.throws(() => loadSmartIt({ ...base, SMARTIT_DB_PASSWORD: '', SMARTIT_DB_PASSWORD_FILE: '/no/such/file', SMARTIT_DB_ENCRYPT: '0' }, 'prod', []), /SMARTIT_DB_ENCRYPT/);
    const w3: string[] = [];
    assert.equal(loadSmartIt({ ...base, SMARTIT_DB_TRUST_SERVER_CERT: '0' }, 'dev', w3)?.db.trustServerCertificate, false);
    assert.deepEqual(w3, []);
    assert.ok([...w1, ...w2].every((m) => !m.includes('secret-pw')));
  });
});
