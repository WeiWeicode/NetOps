/**
 * AV-0 帳號 ↔ IP 對照表連動(AD-VIZ-PLAN §5):帳號正規化、工號索引(一人多筆)、來源 IP 本人 / 他人 / 未登記
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildEmployeeIndex, linkAccount, normalizeAdAccount, normalizeSourceIp } from '../../src/modules/ip-names/account.js';
import { buildIndex, type IpNameEntry } from '../../src/modules/ip-names/core.js';
import { createIpNameService } from '../../src/modules/ip-names/service.js';
import { createIpNameStore } from '../../src/infra/store/ip-names.js';

const entry = (ip: string, employeeId: string, name: string, extra: Partial<IpNameEntry> = {}): IpNameEntry => ({
  id: ip,
  ip,
  name,
  department: '',
  device: '',
  deviceType: '',
  note: '',
  employeeId,
  deptCode: '',
  source: 'manual',
  lastSeenAt: null,
  updatedAt: '',
  updatedBy: '',
  ...extra,
});

describe('normalizeAdAccount', () => {
  it('去網域前綴與後綴、轉大寫', () => {
    for (const raw of ['GSMC\\s101027', 's101027@gsmc.com.tw', ' S101027 ', 'gsmc\\S101027@x']) {
      assert.deepEqual(normalizeAdAccount(raw), { account: 'S101027', employeeId: 'S101027', machine: false }, raw);
    }
  });

  it('工號格式:1–2 個英文字母 + 6 位數字(需求方 2026-12-01)', () => {
    assert.equal(normalizeAdAccount('S101027').employeeId, 'S101027');
    assert.equal(normalizeAdAccount('GV112001').employeeId, 'GV112001');
    assert.equal(normalizeAdAccount('gsmc\\gv112001').employeeId, 'GV112001', '小寫轉大寫');
    assert.equal(normalizeAdAccount('ABC112001').employeeId, null, '3 個字母不接受');
    assert.equal(normalizeAdAccount('GV11200').employeeId, null);
  });

  it('電腦帳號與非工號格式回「查不到」(employeeId null),不猜', () => {
    assert.deepEqual(normalizeAdAccount('GSMC\\PC-001$'), { account: 'PC-001$', employeeId: null, machine: true });
    assert.deepEqual(normalizeAdAccount('S101027$'), { account: 'S101027$', employeeId: null, machine: true });
    assert.deepEqual(normalizeAdAccount('S101027$@gsmc.com.tw'), { account: 'S101027$', employeeId: null, machine: true });
    assert.deepEqual(normalizeAdAccount('GSMC\\'), { account: '', employeeId: null, machine: false });
    for (const raw of ['administrator', 'svc_backup', 'S10102', 'S1010270', '1101027', 'SS01027', '', null, undefined]) {
      assert.equal(normalizeAdAccount(raw).employeeId, null, String(raw));
    }
  });
});

describe('normalizeSourceIp', () => {
  it('去 IPv4-mapped 前綴;不是 IPv4 回 null', () => {
    assert.equal(normalizeSourceIp('::ffff:10.1.2.3'), '10.1.2.3');
    assert.equal(normalizeSourceIp(' 10.1.2.3 '), '10.1.2.3');
    for (const bad of ['-', '::1', 'fe80::1', '10.1.2', '', null, undefined]) assert.equal(normalizeSourceIp(bad), null, String(bad));
  });
});

describe('buildEmployeeIndex / linkAccount', () => {
  const entries = [
    entry('10.1.1.5', 'S101027', '李淑真', { device: 'NB-1', lastSeenAt: '2026-11-29T07:00:00+08:00' }),
    entry('10.1.1.6', 'S101027', '李淑真', { device: 'PC-2', lastSeenAt: '2026-11-30T07:00:00+08:00' }),
    entry('10.1.1.7', 'S112009', '王小明'),
    entry('10.1.2.0/24', '', '', { department: '業務網段' }),
  ];
  const ipIdx = buildIndex(entries);
  const empIdx = buildEmployeeIndex(entries);

  it('工號索引:一人多筆、最近回報的在前、查詢不分大小寫', () => {
    assert.equal(empIdx.size, 2);
    assert.deepEqual(empIdx.entriesOf('s101027').map((e) => e.ip), ['10.1.1.6', '10.1.1.5']);
    assert.deepEqual(empIdx.entriesOf('S999999'), []);
  });

  it('本人電腦 / 他人電腦 / 網段沒有工號 / 未登記 / 帳號查不到', () => {
    const self = linkAccount(ipIdx, empIdx, 'GSMC\\s101027', '::ffff:10.1.1.5');
    assert.equal(self.relation, 'self');
    assert.deepEqual(self.owner.map((e) => e.device), ['PC-2', 'NB-1']);
    assert.equal(self.source?.name, '李淑真');
    const other = linkAccount(ipIdx, empIdx, 's101027@gsmc.com.tw', '10.1.1.7');
    assert.equal(other.relation, 'other');
    assert.equal(other.source?.employeeId, 'S112009');
    assert.equal(linkAccount(ipIdx, empIdx, 'S101027', '10.1.2.33').relation, 'unlinked');
    assert.equal(linkAccount(ipIdx, empIdx, 'S101027', '10.9.9.9').relation, 'unregistered');
    assert.equal(linkAccount(ipIdx, empIdx, 'S101027', null).relation, 'unregistered');
    const unknown = linkAccount(ipIdx, empIdx, 'administrator', '10.1.1.5');
    assert.equal(unknown.relation, 'unknown');
    assert.deepEqual(unknown.owner, []);
    assert.equal(unknown.source?.ip, '10.1.1.5', '帳號查不到仍回來源持有者');
    assert.equal(linkAccount(ipIdx, empIdx, 'PC-001$', '10.1.1.5').relation, 'unknown');
    // 工號格式但對照表沒有登記這個人
    const nobody = linkAccount(ipIdx, empIdx, 'S999999', '10.1.1.5');
    assert.deepEqual([nobody.owner.length, nobody.relation], [0, 'other']);
    // 來源 IP 對到有工號的網段列:依該列工號判斷
    const seg = buildIndex([...entries, entry('10.3.0.0/24', 'S101027', '李淑真')]);
    assert.equal(linkAccount(seg, empIdx, 'S101027', '10.3.0.9').relation, 'self');
  });

  it('回傳的列不含備註與修改人', () => {
    const r = linkAccount(ipIdx, empIdx, 'S101027', '10.1.1.5');
    assert.ok(!('note' in r.source!) && !('updatedBy' in r.source!));
  });
});

describe('服務:舊資料讀取補新欄位、連動用快取的工號索引', () => {
  it('AV-0 之前的 JSON 檔可讀;寫入後才以新格式存', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ipn-'));
    try {
      fs.mkdirSync(path.join(root, 'ipnames'));
      const store = createIpNameStore(root);
      store.saveIpNames({ version: 3, entries: [{ id: 'a', ip: '10.1.1.5', name: 's101027(李淑真)', department: 'S1710(人資課)', device: '', deviceType: '', note: '', updatedAt: 't', updatedBy: 'x' }] });
      const svc = createIpNameService(store);
      const e = svc.list().items[0]!;
      assert.deepEqual([e.employeeId, e.deptCode, e.source, e.lastSeenAt], ['', '', 'manual', null]);
      assert.equal(svc.linkAccount('S101027', '10.1.1.5').relation, 'unlinked', '舊格式(姓名欄含工號)不猜');
      svc.update('a', { ip: '10.1.1.5', name: '李淑真', department: '人資課', employeeId: 's101027', deptCode: 'S1710' }, 'S000001 測試');
      assert.equal(svc.linkAccount('gsmc\\s101027', '10.1.1.5').relation, 'self');
      // 舊前端修改(沒帶工號、部門代號)不清空;帶空字串才清除
      assert.equal(svc.update('a', { ip: '10.1.1.5', name: '李淑真', department: '人資課' }, 'S000001 測試').employeeId, 'S101027');
      assert.equal(svc.update('a', { ip: '10.1.1.5', name: '李淑真', deptCode: '' }, 'S000001 測試').deptCode, '');
      const saved = store.listIpNames<IpNameEntry>();
      assert.equal(saved.version, 6);
      assert.deepEqual([saved.entries[0]!.employeeId, saved.entries[0]!.source, saved.entries[0]!.lastSeenAt], ['S101027', 'manual', null]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
