/**
 * P2(2026-12-11 驗收 docs/test-reports/2026-12-11-ao-3-7-uat.md §4):
 * Windows 內建 / 預設群組(CN=Builtin、CN=Users)的微軟預設說明含 "Password",不套密碼遮罩;其他物件規則不變。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AdObjectRow } from '../../src/infra/db/ad-directory.js';
import { computeAdHealthChecks } from '../../src/modules/ad-directory/core/health.js';
import {
  DEFAULT_WINDOWS_BUILTIN_GROUPS,
  isWindowsBuiltinGroup,
  maskObjectAttributeDiff,
  maskObjectDescription,
  MASKED_DESCRIPTION_TEXT,
} from '../../src/modules/ad-directory/core/mask.js';

const BUILTIN = DEFAULT_WINDOWS_BUILTIN_GROUPS;

function makeObj(partial: Partial<AdObjectRow> & { objectGuid: string; objectClass: AdObjectRow['objectClass'] }): AdObjectRow {
  return {
    domain: 'gsmc.com.tw',
    dn: `CN=${partial.name ?? 'obj'},OU=Staff,DC=gsmc,DC=com,DC=tw`,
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
    lockoutKnown: null,
    accountExpiresAt: null,
    lastLogonAt: null,
    pwdLastSetAt: null,
    groupScope: partial.objectClass === 'group' ? 'global' : null,
    groupSecurity: partial.objectClass === 'group' ? true : null,
    managedBy: null,
    dnsHostName: null,
    os: null,
    osVersion: null,
    hasGpLink: null,
    usnChanged: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    changedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
    syncedAt: '2026-12-11T03:00:00.000Z',
    ...partial,
  };
}

const RODC_ALLOWED = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000001',
  objectClass: 'group',
  name: 'Allowed RODC Password Replication Group',
  sam: 'Allowed RODC Password Replication Group',
  dn: 'CN=Allowed RODC Password Replication Group,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: 'Members in this group can have their passwords replicated to all read-only domain controllers in the domain',
});
const CRYPTO_OPS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000002',
  objectClass: 'group',
  name: 'Cryptographic Operators',
  sam: 'Cryptographic Operators',
  dn: 'CN=Cryptographic Operators, CN=Builtin, DC=gsmc, DC=com, DC=tw',
  description: 'Members are authorized to perform cryptographic operations. Password',
});
const USER_PWD = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000003',
  objectClass: 'user',
  name: 'S123456',
  sam: 'S123456',
  description: 'Password1234',
});
// 名稱同內建群組但不在 CN=Builtin / CN=Users(自建 OU)→ 照常遮罩
const FAKE_BUILTIN = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000004',
  objectClass: 'group',
  name: 'Cryptographic Operators',
  sam: 'Cryptographic Operators',
  dn: 'CN=Cryptographic Operators,OU=Staff,DC=gsmc,DC=com,DC=tw',
  description: 'pwd: abc123',
});
// 在 CN=Users 但不是內建群組名稱(自建群組放錯位置)→ 照常遮罩
const CUSTOM_IN_USERS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000005',
  objectClass: 'group',
  name: 'IT-Team',
  sam: 'IT-Team',
  dn: 'CN=IT-Team,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '共用密碼 1234',
});
// 在 CN=Users 的使用者(例 Administrator 帳號)→ 照常遮罩
const USER_IN_USERS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000006',
  objectClass: 'user',
  name: 'Domain Users',
  sam: 'Domain Users',
  dn: 'CN=Domain Users,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: 'password: x',
});

describe('P2 Windows 內建群組說明不套密碼遮罩', () => {
  it('以 DN(CN=Builtin / CN=Users)與名稱清單判斷內建群組', () => {
    assert.equal(isWindowsBuiltinGroup(RODC_ALLOWED, BUILTIN), true);
    assert.equal(isWindowsBuiltinGroup(CRYPTO_OPS, BUILTIN), true);
    assert.equal(isWindowsBuiltinGroup(FAKE_BUILTIN, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(CUSTOM_IN_USERS, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(USER_IN_USERS, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(RODC_ALLOWED, []), false, '清單設成空白即全部照常遮罩');
  });

  it('內建群組說明原文顯示;一般使用者 Password1234、冒名內建群組仍遮罩', () => {
    assert.deepEqual(maskObjectDescription(RODC_ALLOWED, BUILTIN), { text: RODC_ALLOWED.description, masked: false });
    assert.deepEqual(maskObjectDescription(CRYPTO_OPS, BUILTIN), { text: CRYPTO_OPS.description, masked: false });
    assert.deepEqual(maskObjectDescription(USER_PWD, BUILTIN), { text: MASKED_DESCRIPTION_TEXT, masked: true });
    assert.deepEqual(maskObjectDescription(FAKE_BUILTIN, BUILTIN), { text: MASKED_DESCRIPTION_TEXT, masked: true });
    assert.deepEqual(maskObjectDescription(CUSTOM_IN_USERS, BUILTIN), { text: MASKED_DESCRIPTION_TEXT, masked: true });
    assert.deepEqual(maskObjectDescription(USER_IN_USERS, BUILTIN), { text: MASKED_DESCRIPTION_TEXT, masked: true });
  });

  it('異動紀錄:內建群組保留原文,其他物件照常遮罩', () => {
    const diff = { description: { old: 'old password text', new: 'new password text' } };
    assert.deepEqual(maskObjectAttributeDiff(diff, RODC_ALLOWED, BUILTIN), diff);
    assert.deepEqual(maskObjectAttributeDiff(diff, USER_PWD, BUILTIN), {
      description: { old: MASKED_DESCRIPTION_TEXT, new: MASKED_DESCRIPTION_TEXT },
    });
    assert.deepEqual(maskObjectAttributeDiff(diff, null, BUILTIN), {
      description: { old: MASKED_DESCRIPTION_TEXT, new: MASKED_DESCRIPTION_TEXT },
    });
  });

  it('健康檢查「說明欄疑似含密碼」不列內建群組', () => {
    const res = computeAdHealthChecks({
      objects: [RODC_ALLOWED, CRYPTO_OPS, USER_PWD, FAKE_BUILTIN],
      members: [],
      recentGroupChanges: [],
      vpnGroupGuids: new Set(),
      privilegedGroups: [],
      resignedOus: [],
      staleDays: 90,
      lockoutDurationMin: 30,
      nowMs: Date.parse('2026-12-11T08:00:00Z'),
      builtinGroups: BUILTIN,
    });
    const guids = res.descriptionSuspectedPassword.map((x) => x.objectGuid).sort();
    assert.deepEqual(guids, [USER_PWD.objectGuid, FAKE_BUILTIN.objectGuid].sort());
  });
});
