/**
 * P2(2026-12-11 驗收 docs/archive/test-reports/2026-12-11-ao-3-7-uat.md §4):
 * Windows 內建 / 預設群組(CN=Builtin、CN=Users)的微軟預設說明含「密碼」字樣;只放過預設片語,其他文字照常遮罩(security-auditor M1)。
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
  sam: 'ALLOWED RODC PASSWORD REPLICATION GROUP',
  dn: 'CN=Allowed RODC Password Replication Group,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: 'Members in this group can have their passwords replicated to all read-only domain controllers in the domain',
});
const RODC_DENIED_ZH = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000007',
  objectClass: 'group',
  name: 'Denied RODC Password Replication Group',
  sam: 'DENIED RODC PASSWORD REPLICATION GROUP',
  dn: 'CN=Denied RODC Password Replication Group,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '這個群組中的成員無法將他們的密碼複寫到網域中的任何唯讀網域控制站',
});
const CRYPTO_OPS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000002',
  objectClass: 'group',
  name: 'Cryptographic Operators',
  sam: 'CRYPTOGRAPHIC OPERATORS',
  dn: 'CN=Cryptographic Operators, CN=Builtin, DC=gsmc, DC=com, DC=tw',
  description: '成員已獲授權執行密碼編譯操作。',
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
  sam: 'CRYPTOGRAPHIC OPERATORS',
  dn: 'CN=Cryptographic Operators,OU=Staff,DC=gsmc,DC=com,DC=tw',
  description: '密碼編譯 pwd: abc123',
});
// 在 CN=Users 但不是內建群組名稱(自建群組放錯位置)→ 照常遮罩
const CUSTOM_IN_USERS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000005',
  objectClass: 'group',
  name: 'IT-Team',
  sam: 'IT-TEAM',
  dn: 'CN=IT-Team,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '共用密碼 1234',
});
// 在 CN=Users 的使用者 → 照常遮罩
const USER_IN_USERS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000006',
  objectClass: 'user',
  name: 'Domain Users',
  sam: 'DOMAIN USERS',
  dn: 'CN=Domain Users,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: 'password: x',
});
// security-auditor M1:CN=Users 裡冒名 Builtin 名稱(真品在 CN=Builtin)→ 遮罩
const IMPOSTER_ADMINS = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000008',
  objectClass: 'group',
  name: 'Administrators',
  sam: 'ADMINISTRATORS',
  dn: 'CN=Administrators,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '密碼 P@ss1234',
});
// sam 與內建名稱不同 → 不算內建
const SAM_DIFF = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000009',
  objectClass: 'group',
  name: 'Domain Guests',
  sam: 'GUESTS-OLD',
  dn: 'CN=Domain Guests,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '密碼複寫 pwd=1',
});
// 真的內建群組,但有人在說明寫密碼 → 仍遮罩
const DOMAIN_USERS_PWD = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000010',
  objectClass: 'group',
  name: 'Domain Users',
  sam: 'DOMAIN USERS',
  dn: 'CN=Domain Users,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: '所有網域使用者 密碼 1234',
});
// DN 含跳脫逗號:CN 為 "x,CN=Users",實際在網域根 → 不算在 CN=Users
const ESCAPED = makeObj({
  objectGuid: '41000000-0000-4000-8000-000000000011',
  objectClass: 'group',
  name: 'Domain Users',
  sam: 'DOMAIN USERS',
  dn: 'CN=x\\,CN=Users,DC=gsmc,DC=com,DC=tw',
  description: 'pwd 1',
});

describe('P2 Windows 內建群組說明:只放過微軟預設片語', () => {
  it('以容器(Builtin / Users 各自名單)、name = sam 與設定清單判斷內建群組', () => {
    assert.equal(isWindowsBuiltinGroup(RODC_ALLOWED, BUILTIN), true);
    assert.equal(isWindowsBuiltinGroup(RODC_DENIED_ZH, BUILTIN), true);
    assert.equal(isWindowsBuiltinGroup(CRYPTO_OPS, BUILTIN), true);
    assert.equal(isWindowsBuiltinGroup(FAKE_BUILTIN, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(CUSTOM_IN_USERS, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(USER_IN_USERS, BUILTIN), false);
    assert.equal(isWindowsBuiltinGroup(IMPOSTER_ADMINS, BUILTIN), false, 'Builtin 名稱放在 CN=Users 不算');
    assert.equal(isWindowsBuiltinGroup(SAM_DIFF, BUILTIN), false, 'sam 不同不算');
    assert.equal(isWindowsBuiltinGroup(ESCAPED, BUILTIN), false, '跳脫逗號不算在 CN=Users');
    assert.equal(isWindowsBuiltinGroup(RODC_ALLOWED, []), false, '清單設成空白即全部照常遮罩');
    assert.equal(isWindowsBuiltinGroup(RODC_ALLOWED, ['Domain Users']), false, '設定只能縮小範圍');
  });

  it('內建群組預設說明(中英文)原文顯示;其餘情況照常遮罩', () => {
    for (const o of [RODC_ALLOWED, RODC_DENIED_ZH, CRYPTO_OPS]) {
      assert.deepEqual(maskObjectDescription(o, BUILTIN), { text: o.description, masked: false }, o.name!);
    }
    for (const o of [USER_PWD, FAKE_BUILTIN, CUSTOM_IN_USERS, USER_IN_USERS, IMPOSTER_ADMINS, SAM_DIFF, DOMAIN_USERS_PWD, ESCAPED]) {
      assert.deepEqual(maskObjectDescription(o, BUILTIN), { text: MASKED_DESCRIPTION_TEXT, masked: true }, o.name!);
    }
  });

  it('異動紀錄:內建群組逐筆判斷前後值', () => {
    const diff = { description: { old: '他們的密碼複寫到唯讀網域控制站', new: '密碼複寫 密碼 1234' } };
    assert.deepEqual(maskObjectAttributeDiff(diff, RODC_DENIED_ZH, BUILTIN), {
      description: { old: '他們的密碼複寫到唯讀網域控制站', new: MASKED_DESCRIPTION_TEXT },
    });
    assert.deepEqual(maskObjectAttributeDiff(diff, USER_PWD, BUILTIN), {
      description: { old: MASKED_DESCRIPTION_TEXT, new: MASKED_DESCRIPTION_TEXT },
    });
    assert.deepEqual(maskObjectAttributeDiff(diff, null, BUILTIN), {
      description: { old: MASKED_DESCRIPTION_TEXT, new: MASKED_DESCRIPTION_TEXT },
    });
  });

  it('健康檢查「說明欄疑似含密碼」不列內建群組預設說明,但列出被寫入密碼的內建群組', () => {
    const res = computeAdHealthChecks({
      objects: [RODC_ALLOWED, RODC_DENIED_ZH, CRYPTO_OPS, USER_PWD, FAKE_BUILTIN, DOMAIN_USERS_PWD],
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
    assert.deepEqual(guids, [USER_PWD.objectGuid, FAKE_BUILTIN.objectGuid, DOMAIN_USERS_PWD.objectGuid].sort());
  });
});
