/**
 * AV-2 整合測試:真 ClickHouse(CI check:ingest-int 的一次性容器,deploy/clickhouse 的 schema 與 migrations/005)。
 *   INT_CLICKHOUSE_URL(127.0.0.1)、INT_CLICKHOUSE_PASSWORD_FILE(netops_writer;讀取也用這個帳號,它有 SELECT)
 * 驗證 ad-charts.ts 的 SQL 在真 ClickHouse 可執行且結果正確:帳號正規化(網域前綴 / @ 後綴合併成同一個工號)、
 * 失敗 / 鎖定統計與來源、電腦帳號排除、原因、來源 IP、特權異動、生命週期、各 DC、彙總表(ad_heat_*)與時段明細。
 * 用前天 06:00–07:00(其他整合測試不寫這段時間)與每次唯一的 DC、帳號;彙總表不分 DC,只檢查 ≥ 本次寫入。
 */
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import { before, describe, it } from 'node:test';
import { createAdChartReader } from '../../src/infra/clickhouse/ad-charts.js';
import { createClickHouseWriter } from '../../src/infra/clickhouse/index.js';
import { toAdRow } from '../../src/ingest/ad-rows.js';
import { msg4625, msg4728 } from '../fixtures/fake-ad-receiver.js';

const CH_URL = process.env.INT_CLICKHOUSE_URL ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(CH_URL)) throw new Error('整合測試只連本機一次性容器:請設定 INT_CLICKHOUSE_URL(127.0.0.1)');
const cfg = { url: CH_URL, user: 'netops_writer', password: fs.readFileSync(process.env.INT_CLICKHOUSE_PASSWORD_FILE ?? '', 'utf8').trim() };
const ch = createClickHouseWriter(cfg);
const reader = createAdChartReader(cfg);

const DAY_MS = 86_400_000;
const HOUR = 3600_000;
const pad = (n: number) => String(n).padStart(2, '0');
const NOW = Date.now();
const d = new Date(NOW - 2 * DAY_MS + 8 * HOUR);
const D = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const FROM = Date.parse(`${D}T06:00:00+08:00`);
const TO = FROM + HOUR;
const DC = `IV2-${randomBytes(4).toString('hex').toUpperCase()}`;
const EMP = `X${randomInt(100000, 999999)}`;
const OTHER = `Y${randomInt(100000, 999999)}`;
const PC = `PC${randomBytes(3).toString('hex').toUpperCase()}$`;

let rid = 1;
const row = (hms: string, eventId: number, message: string, channel = 'Security') =>
  toAdRow(
    JSON.stringify({ computer: DC, domain: 'it.local', channel, eventId, recordId: String(rid++), logEpoch: 0, time: `${D}T${hms}.000+08:00`, level: 'Audit Failure', provider: 'Microsoft-Windows-Security-Auditing', message }),
    NOW,
    { badTime: false },
  )!;
const msg4740 = (acct: string, caller: string) =>
  `已鎖定使用者帳戶。\r\n\r\n主體:\r\n\t帳戶名稱:\t\tDC1$\r\n\r\n鎖定的帳戶:\r\n\t帳戶名稱:\t\t${acct}\r\n\r\n其他資訊:\r\n\tCaller Computer Name:\t${caller}`;
const msg4724 = (actor: string, target: string) => `已嘗試重設帳戶的密碼。\r\n\r\n主體:\r\n\t帳戶名稱:\t\t${actor}\r\n\r\n目標帳戶:\r\n\t帳戶名稱:\t\t${target}`;

describe('AV-2 AD 圖表 SQL(真 ClickHouse)', () => {
  before(async () => {
    await ch.ping();
    const rows = [
      // EMP:三種寫法 → 同一個工號;兩個來源 IP
      row('06:01:00', 4625, msg4625(`GSMC\\${EMP.toLowerCase()}`, '10.88.1.1')),
      row('06:02:00', 4625, msg4625(`${EMP.toLowerCase()}@gsmc.com.tw`, '10.88.1.1')),
      row('06:03:00', 4625, msg4625(EMP, '10.88.1.2')),
      // OTHER:被鎖定 3 次
      row('06:10:00', 4740, msg4740(OTHER, 'PC-LOCK')),
      row('06:20:00', 4740, msg4740(OTHER, 'PC-LOCK')),
      row('06:30:00', 4740, msg4740(OTHER, 'PC-LOCK')),
      // 電腦帳號
      row('06:40:00', 4625, msg4625(PC, '10.88.1.3')),
      // 特權群組異動、重設密碼
      row('06:50:00', 4728, msg4728('ADMIN1', EMP, 'Domain Admins')),
      row('06:55:00', 4724, msg4724('ADMIN1', OTHER)),
    ];
    await ch.insert('ad', rows, `iv2:${DC}:seed`);
  });

  it('帳號統計:網域前綴 / @ 後綴合併;鎖定時間與工作站;電腦帳號預設排除', async () => {
    const a = await reader.accountStats(FROM, TO, { includeMachine: false, limit: 5000 });
    const emp = a.find((x) => x.account === EMP)!;
    assert.ok(emp, '找不到正規化後的工號');
    assert.equal(emp.fails, 3);
    assert.equal(emp.failSources, 2);
    assert.equal(emp.failSrcIps[0], '10.88.1.1');
    assert.ok(emp.topReason.length > 0);
    assert.equal(emp.lastFailAt, Date.parse(`${D}T06:03:00+08:00`));
    const oth = a.find((x) => x.account === OTHER)!;
    assert.equal(oth.lockouts, 3);
    assert.deepEqual(oth.lockWorkstations, ['PC-LOCK']);
    assert.equal(oth.lockTimes.length, 3);
    assert.equal(oth.lockTimes[0], Date.parse(`${D}T06:10:00+08:00`));
    assert.ok(!a.some((x) => x.account === PC));
    const all = await reader.accountStats(FROM, TO, { includeMachine: true, limit: 5000 });
    assert.equal(all.find((x) => x.account === PC)?.fails, 1);
  });

  it('原因、來源 IP、特權異動、生命週期、各 DC', async () => {
    assert.ok((await reader.failReasons(FROM, TO, 20)).length > 0);
    const src = await reader.failSources(FROM, TO, 200);
    assert.equal(src.find((x) => x.ip === '10.88.1.1')?.accounts, 1);
    const priv = await reader.privChanges(FROM, TO, 200);
    const p = priv.find((x) => x.computer === DC)!;
    assert.equal(p.eventId, 4728);
    assert.equal(p.privileged, true);
    const life = await reader.lifecycle('1h', FROM, TO);
    assert.ok(life.some((x) => x.t === FROM && x.passwordReset >= 1));
    const dc = await reader.dcVolume('1h', FROM, TO);
    assert.equal(dc.find((x) => x.computer === DC)?.count, 9);
  });

  it('彙總表與時段明細', async () => {
    const h = await reader.heatRows('1h', FROM, TO);
    const r = h.find((x) => x.t === FROM)!;
    assert.ok(r.fail >= 4 && r.lockout >= 3 && r.priv >= 1);
    assert.ok((await reader.heatEarliest('5m'))! <= FROM);
    const s = await reader.slice({ fromMs: FROM, toMs: TO, computer: DC, metric: 'fail' }, 2, 20);
    assert.equal(s.summary.total, 4);
    assert.equal(s.summary.fail, 4);
    assert.equal(s.top.accounts[0]!.key, EMP);
    assert.equal(s.top.accounts[0]!.count, 3);
    assert.equal(s.rows.length, 2);
    assert.equal(s.more, true);
    assert.ok(s.rows[0]!.time >= s.rows[1]!.time);
    const lock = await reader.slice({ fromMs: FROM, toMs: TO, computer: DC, metric: 'lockout', account: OTHER.toLowerCase() }, 10, 20);
    assert.equal(lock.summary.total, 3);
  });
});
