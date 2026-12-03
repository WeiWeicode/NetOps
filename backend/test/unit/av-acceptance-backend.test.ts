/**
 * AV 驗收後端修正(2026-12-02;docs/reviews/2026-12-02-av-acceptance.md AC-01 / AC-06 / AC-09 / AC-11、
 * docs/reviews/2026-12-02-av-4-code-review.md CR-07):只用假資料
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { FAIL_WHERE, NO_ACCOUNT_WHERE } from '../../src/infra/clickhouse/ad-charts.js';
import { adWhere } from '../../src/infra/clickhouse/ad-reader.js';
import { buildAdFilter, enrichEvent, NT_STATUS, toEvent } from '../../src/modules/ad/core/adlog.js';
import { adDayReady } from '../../src/modules/ftp/daily-sync.js';
import type { IpNameEntry } from '../../src/modules/ip-names/core.js';
import { compareSmartIt, type SmartItRow } from '../../src/modules/ip-names/smartit.js';
import { createSmartItSync, type SmartItPending } from '../../src/modules/ip-names/smartit-sync.js';

const MAP = { time: 0, eventId: 1, level: 2, provider: 3, computer: 4, recordId: 5, message: 6 };
const parse = (eventId: number, message: string) =>
  enrichEvent(toEvent(['2026-12-02T10:00:00', String(eventId), '稽核失敗', 'Microsoft-Windows-Security-Auditing', 'GSMC-DC1', '1', message], MAP, 'Security')) as Record<string, unknown>;

const repo = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');

describe('AC-01 / AC-11:事件解析', () => {
  it('4776:帳號取「登入帳戶」、原因取「錯誤碼」並轉中文', () => {
    const e = parse(4776, '電腦嘗試驗證帳戶的認證。\n\n驗證封裝:\tMICROSOFT_AUTHENTICATION_PACKAGE_V1_0\n登入帳戶:\tS093012\n來源工作站:\tGSMC-WEB\n錯誤碼:\t0xC000006A');
    assert.equal(e.account, 'S093012');
    assert.equal(e.workstation, 'GSMC-WEB');
    assert.equal(e.reason, '密碼錯誤（0xC000006A）');
  });

  it('4776 帳號空白:帳號維持空白(不會抓到下一行的「來源工作站」),0xC0000064 = 帳號不存在', () => {
    const e = parse(4776, '電腦嘗試驗證帳戶的認證。\n\n驗證封裝:\tMICROSOFT_AUTHENTICATION_PACKAGE_V1_0\n登入帳戶:\t\n來源工作站:\t\\\\DESKTOP-X1\n錯誤碼:\t0xC0000064');
    assert.equal(e.account, '');
    assert.equal(e.workstation, '\\\\DESKTOP-X1');
    assert.equal(e.reason, '帳號不存在（0xC0000064）');
  });

  it('4776 英文訊息(Logon Account / Error Code)', () => {
    const e = parse(4776, 'The computer attempted to validate the credentials for an account.\n\nAuthentication Package:\tMICROSOFT_AUTHENTICATION_PACKAGE_V1_0\nLogon Account:\tsvc_scan\nSource Workstation:\tMON-01\nError Code:\t0xC0000234');
    assert.equal(e.account, 'svc_scan');
    assert.equal(e.reason, '帳號已鎖定（0xC0000234）');
  });

  it('4740:工作站取「呼叫者電腦名稱」', () => {
    const e = parse(
      4740,
      '已鎖定使用者帳戶。\n\n主旨:\n\t安全性識別碼:\t\tS-1-5-18\n\t帳戶名稱:\t\tGSMC-DC1$\n\n鎖定的帳戶:\n\t安全性識別碼:\t\tS-1-5-21-1\n\t帳戶名稱:\t\tS108005\n\n其他資訊:\n\t呼叫者電腦名稱:\tS4112-S108005A',
    );
    assert.equal(e.account, 'S108005');
    assert.equal(e.workstation, 'S4112-S108005A');
  });
});

describe('AC-01:登入失敗的條件與 migration 一致', () => {
  it('ad-charts FAIL_WHERE / NO_ACCOUNT_WHERE', () => {
    assert.equal(FAIL_WHERE, "(event_id IN (4625, 4771) OR (event_id = 4776 AND account != ''))");
    assert.equal(NO_ACCOUNT_WHERE, "(event_id = 4776 AND account = '')");
  });

  it('migrations/006 三個 MV 都用同一個條件;005 不再建立 MV(不會兩組重複計數)', () => {
    const m6 = repo('deploy/clickhouse/migrations/006-av-ad-noaccount-4776.sql');
    const fail = FAIL_WHERE.replace(/event_id/g, 'l.event_id').replace(/account/g, 'l.account');
    for (const g of ['5m', '1h', '1d']) assert.match(m6, new RegExp(`CREATE MATERIALIZED VIEW IF NOT EXISTS netops\\.ad_heat_${g}_mv2 TO netops\\.ad_heat_${g} AS`));
    assert.equal(m6.split(`countIf(${fail}) AS fail_logons`).length - 1, 3);
    for (const g of ['5m', '1h', '1d']) assert.match(m6, new RegExp(`DROP VIEW IF EXISTS netops\\.ad_heat_${g}_mv;`));
    assert.doesNotMatch(repo('deploy/clickhouse/migrations/005-ad1-ad-events.sql'), /CREATE MATERIALIZED VIEW/);
    // 一次性重建用的 SELECT 和 MV 相同
    const fix = repo('deploy/clickhouse/ad-fix-006.sql');
    assert.equal(fix.split(`countIf(${fail}) AS fail_logons`).length - 1, 3);
  });

  it('ad-fix-006.sql 的狀態碼對照和 adlog.js NT_STATUS 相同', () => {
    const fix = repo('deploy/clickhouse/ad-fix-006.sql');
    const keys = Object.keys(NT_STATUS);
    const vals = Object.values(NT_STATUS);
    assert.ok(fix.includes(`[${keys.map((k) => `'${k}'`).join(', ')}], [${vals.map((v) => `'${v}'`).join(', ')}]`));
  });
});

describe('CR-07:privileged 篩選', () => {
  it('ClickHouse:privileged = 1 或 1102 / 4794(同特權群組異動卡片)', () => {
    const { where } = adWhere({ fromMs: 0, toMs: 1000, privileged: true });
    assert.ok(where.endsWith('AND (privileged = 1 OR event_id IN (1102, 4794))'));
    assert.doesNotMatch(adWhere({ fromMs: 0, toMs: 1000 }).where, /privileged/);
  });

  it('FTP 來源(buildAdFilter)同樣條件', () => {
    const test = buildAdFilter({ privileged: true });
    const ev = (eventId: number, privileged = false) => ({ eventId, privileged, message: '', provider: '' });
    assert.equal(test(ev(4728, true)), true);
    assert.equal(test(ev(4728, false)), false);
    assert.equal(test(ev(1102)), true);
    assert.equal(test(ev(4794)), true);
    assert.equal(test(ev(4625)), false);
  });
});

describe('AC-06:AD 每日摘要不等 PA 三類', () => {
  const cat = (key: string, state: string, stale = false) => ({ key, label: key, noFileDays: 0, stale, days: [{ day: '2026/12/01', state }] as { day: string; state: 'done' }[] });
  it('AD 前一天已匯入:PA User-ID 還沒到也可以產生', () => {
    assert.equal(adDayReady({ state: 'retrying', categories: [cat('userid', 'pending'), cat('ad', 'done')] }), true);
  });
  it('AD 前一天還沒匯入、今天還沒開始、每日同步關閉:不產生', () => {
    assert.equal(adDayReady({ state: 'retrying', categories: [cat('ad', 'pending')] }), false);
    assert.equal(adDayReady({ state: 'waiting', categories: [cat('ad', 'done')] }), false);
    assert.equal(adDayReady({ state: 'disabled', categories: [] }), false);
  });
  it('沒有 AD 類別或 AD 判定中斷:不等', () => {
    assert.equal(adDayReady({ state: 'retrying', categories: [cat('userid', 'pending')] }), true);
    assert.equal(adDayReady({ state: 'retrying', categories: [cat('ad', 'none', true)] }), true);
  });
});

describe('AC-09:SmartIT 非工號帳號可勾選匯入', () => {
  const row = (ip: string, userid: string, auditDate: string, computername: string): SmartItRow => ({ computername, userid, ip, auditDate, isdelete: 0 });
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
    source: 'smartit',
    lastSeenAt: null,
    updatedAt: 't0',
    updatedBy: 'x',
    ...extra,
  });
  const stamp = { at: '2026-12-02T07:00:00.000Z', by: 'SmartIT 比對', newId: () => 'new' };

  it('非工號:新 IP 只寫電腦名稱;已有的 IP 只改電腦名稱;同 IP 多使用者取最後回報的', () => {
    const cur = [entry('10.1.1.6', { employeeId: 'S101027', name: '李淑真', device: 'OLD-PC' }), entry('10.1.1.7', { device: 'SAME' })];
    const r = compareSmartIt(
      cur,
      [row('10.1.1.5', 'SYSTEM', '20261201080000', 'PC-OLD'), row('10.1.1.5', 'Administrator', '20261201090000', 'PC-5'), row('10.1.1.6', 'SYSTEM', '20261201090000', 'NEW-PC'), row('10.1.1.7', 'SYSTEM', '20261201090000', 'SAME')],
      [],
      stamp,
    );
    assert.equal(r.stats.proposed, 0, '可選的提議不算在 proposed(預設不寫入)');
    assert.deepEqual(
      r.optional.map((o) => [o.ip, o.account, o.before?.device ?? null, o.after.device, o.after.employeeId, o.after.name, o.after.lastSeenAt]),
      [
        ['10.1.1.5', 'ADMINISTRATOR', null, 'PC-5', '', '', '2026-12-01T09:00:00+08:00'],
        ['10.1.1.6', 'SYSTEM', 'OLD-PC', 'NEW-PC', 'S101027', '李淑真', '2026-12-01T09:00:00+08:00'],
      ],
    );
    assert.ok(r.warnings.some((w) => w.kind === 'ip-conflict' && w.ip === '10.1.1.5'));
    assert.ok(r.warnings.some((w) => w.kind === 'not-employee' && w.ip === '10.1.1.7' && /沒有可寫入的電腦名稱/.test(w.message)));
  });

  it('確認:省略 ips 不寫入可選的;ips 帶到才寫入;不在清單的 IP 400', async () => {
    let saved: SmartItPending | null = null;
    let version = 1;
    let upserts: IpNameEntry[] = [];
    const sync = createSmartItSync({
      source: { fetch: async () => ({ rows: [row('10.1.1.5', 'SYSTEM', '20261201090000', 'PC-5'), row('10.1.1.8', 'S101027', '20261201090000', 'PC-8')], people: [{ employeeId: 'S101027', name: '李淑真', deptCode: 'S1710', deptName: '人資課' }] }) },
      ipNames: {
        snapshot: () => ({ version, entries: [] }) as never,
        upsertFromSync: (_v, u) => ((upserts = u), (version += 1), { total: u.length }),
        touchLastSeen: () => ({ touched: 0, version }),
      },
      store: {
        readSmartItPending: <T>() => saved as T,
        saveSmartItPending: (p) => void (saved = p as SmartItPending),
        removeSmartItPending: () => void (saved = null),
        readSmartItStatus: <T>() => null as T,
        saveSmartItStatus: () => undefined,
      },
      log: { info: () => undefined, warn: () => undefined },
      syncHour: -1,
    });
    await sync.runOnce('manual');
    const p = sync.pending();
    assert.equal(p.counts.optional, 1);
    assert.deepEqual(p.optional!.map((o) => o.ip), ['10.1.1.5']);
    assert.throws(() => sync.confirm(p.id, ['10.9.9.9'], 'u'), /參數驗證失敗/);
    // 全部確認(省略 ips):只寫新增 + 覆蓋
    const all = sync.confirm(p.id, undefined, 'u');
    assert.deepEqual(all, { added: 1, changed: 0, skipped: 0, optional: 0, optionalSkipped: 1, total: 1 });
    assert.deepEqual(upserts.map((e) => e.ip), ['10.1.1.8']);
    // 重新比對後勾選可選的
    await sync.runOnce('manual');
    const p2 = sync.pending();
    const one = sync.confirm(p2.id, ['10.1.1.5'], 'u');
    assert.deepEqual(one, { added: 0, changed: 0, skipped: 1, optional: 1, optionalSkipped: 0, total: 1 });
    assert.deepEqual(upserts.map((e) => [e.ip, e.device, e.employeeId, e.updatedBy]), [['10.1.1.5', 'PC-5', '', 'u']]);
  });
});
