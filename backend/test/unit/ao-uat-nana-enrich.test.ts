/**
 * AO 驗收觀察(需求方 2026-12-11 決定):AD department / title 全空、displayName 多為帳號時,
 * 帳號是工號就用 NaNa 姓名部門補,標示來源;非工號帳號維持 AD;NaNa 讀不到不影響。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AdObjectRow } from '../../src/infra/db/ad-directory.js';
import {
  applyNanaFill,
  createNanaPeopleLookup,
  enrichWithNana,
  needsNanaFill,
} from '../../src/modules/ad-directory/core/nana-enrich.js';
import type { NanaPerson } from '../../src/modules/ip-names/smartit.js';

function user(partial: Partial<AdObjectRow> & { objectGuid: string }): AdObjectRow {
  return {
    domain: 'gsmc.com.tw',
    objectClass: 'user',
    dn: 'CN=x,OU=Staff,DC=gsmc,DC=com,DC=tw',
    ouPath: 'Staff',
    name: null,
    sam: null,
    upn: null,
    displayName: null,
    department: null,
    title: null,
    mail: null,
    description: null,
    flags: 0,
    lockoutAt: null,
    lockoutKnown: true,
    accountExpiresAt: null,
    lastLogonAt: null,
    pwdLastSetAt: null,
    groupScope: null,
    groupSecurity: null,
    managedBy: null,
    dnsHostName: null,
    os: null,
    osVersion: null,
    hasGpLink: null,
    usnChanged: 1,
    createdAt: null,
    changedAt: null,
    deletedAt: null,
    syncedAt: '2026-12-11T03:00:00.000Z',
    ...partial,
  };
}

const EMPTY = user({ objectGuid: 'a1', sam: 'S100004', displayName: 'S100004' });
const AD_FULL = user({ objectGuid: 'a2', sam: 'S100005', displayName: 'AD 姓名', department: 'AD 部門' });
const AD_NAME_ONLY = user({ objectGuid: 'a3', sam: 'S100006', displayName: 'AD 姓名' });
const SERVICE = user({ objectGuid: 'a4', sam: 'svc-backup', displayName: 'Backup Service' });
const NOT_IN_NANA = user({ objectGuid: 'a5', sam: 'GV112001' });

const PEOPLE: NanaPerson[] = [
  { employeeId: 'S100004', name: 'NaNa 甲', deptCode: 'B200', deptName: '資訊部' },
  { employeeId: 'S100004', name: 'NaNa 甲', deptCode: 'A100', deptName: '總經理室' },
  { employeeId: 'S100005', name: 'NaNa 乙', deptCode: 'C', deptName: 'NaNa 部門' },
  { employeeId: 'S100006', name: 'NaNa 丙', deptCode: 'D', deptName: '財會部' },
];

describe('AO 驗收:AD 姓名部門以 NaNa 補', () => {
  it('needsNanaFill:只有工號帳號且姓名或部門空白(姓名等於帳號視為空白)', () => {
    assert.equal(needsNanaFill(EMPTY), true);
    assert.equal(needsNanaFill(AD_FULL), false);
    assert.equal(needsNanaFill(AD_NAME_ONLY), true);
    assert.equal(needsNanaFill(SERVICE), false);
  });

  it('AD 有值用 AD、空白用 NaNa(多主要部門取代號最小)、非工號維持 AD,並標示來源', async () => {
    const lookup = createNanaPeopleLookup({ fetchPeople: async () => PEOPLE });
    const out = await enrichWithNana([EMPTY, AD_FULL, AD_NAME_ONLY, SERVICE, NOT_IN_NANA], lookup);
    const by = new Map(out.map((o) => [o.objectGuid, o]));
    assert.deepEqual(
      [by.get('a1')!.displayName, by.get('a1')!.department, by.get('a1')!.personSource],
      ['NaNa 甲', '總經理室', 'nana'],
    );
    assert.deepEqual([by.get('a2')!.displayName, by.get('a2')!.department, by.get('a2')!.personSource], ['AD 姓名', 'AD 部門', 'ad']);
    assert.deepEqual([by.get('a3')!.displayName, by.get('a3')!.department, by.get('a3')!.personSource], ['AD 姓名', '財會部', 'nana']);
    assert.deepEqual([by.get('a4')!.displayName, by.get('a4')!.personSource], ['Backup Service', 'ad']);
    assert.equal(by.get('a5')!.personSource, undefined);
    assert.equal(EMPTY.department, null, '不改原物件');
  });

  it('NaNa 讀不到時原樣回傳、不丟錯,冷卻期間不重連;日誌不含姓名工號', async () => {
    let calls = 0;
    const logs: unknown[] = [];
    let t = 1_000_000;
    const lookup = createNanaPeopleLookup({
      fetchPeople: async () => {
        calls++;
        throw Object.assign(new Error('x'), { reason: 'connect' });
      },
      now: () => t,
      log: { warn: (obj) => logs.push(obj) },
    });
    const out = await enrichWithNana([EMPTY], lookup);
    assert.equal(out[0]!.displayName, 'S100004');
    assert.equal(out[0]!.personSource, 'ad');
    await enrichWithNana([EMPTY], lookup);
    assert.equal(calls, 1, '5 分鐘內不重連');
    t += 300_001;
    await enrichWithNana([EMPTY], lookup);
    assert.equal(calls, 2);
    assert.deepEqual(logs[0], { reason: 'connect', count: 1 });
    assert.ok(!JSON.stringify(logs).includes('S100004'));
  });

  it('快取:同一工號 1 小時內不重查,查不到的工號也記下', async () => {
    const asked: string[][] = [];
    const lookup = createNanaPeopleLookup({
      fetchPeople: async (ids) => {
        asked.push([...ids]);
        return PEOPLE;
      },
    });
    await lookup.lookup(['S100004', 'GV112001', 'svc-backup']);
    await lookup.lookup(['s100004', 'GV112001']);
    assert.deepEqual(asked, [['S100004', 'GV112001']]);
  });

  it('沒有設定 NaNa(lookup = null)時只標示 AD 來源', async () => {
    const out = await enrichWithNana([EMPTY, AD_FULL], null);
    assert.deepEqual(out.map((o) => o.personSource), ['ad', 'ad']);
    assert.equal(applyNanaFill([user({ objectGuid: 'z', sam: 'S1' })], new Map())[0]!.personSource, undefined);
  });

  it('同時進來的查詢共用一次 NaNa 連線', async () => {
    let calls = 0;
    const lookup = createNanaPeopleLookup({
      fetchPeople: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return PEOPLE;
      },
    });
    const [a, b] = await Promise.all([lookup.lookup(['S100004']), lookup.lookup(['S100004'])]);
    assert.equal(calls, 1);
    assert.equal(a.get('S100004')?.deptName, '總經理室');
    assert.equal(b.get('S100004')?.deptName, '總經理室');
  });
});
