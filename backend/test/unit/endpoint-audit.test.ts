/**
 * SmartIT 第 3 批(P7 USB/軟體異動、P8 外傳檔案統計、P9 軟體授權、P10 久未重開機與機齡)單元測試:
 *   - 純函式邊界:期間(7 天預設 / 90 天上限 / 30 天 history 門檻)、日期解析、LIKE 跳脫、軟體名稱正規化、P10 BIOS 與開機天數
 *   - 資安斷言(K2):P8 SQL 常數絕不含 trans_file / url_address / filepath / filebakpath / title
 *   - API 整合:權限標記、分頁、匯出 CSV、P9 授權數 0 顯示未維護不判超用、SmartIT 異常回 424 / 停用回 503
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SmartItDbError } from '../../src/infra/mssql/smartit.js';
import { P8_UPLOAD_SQL_CONSTANTS, type SmartItAuditSource } from '../../src/infra/mssql/smartit-audit.js';
import {
  escapeLike,
  formatAuditDateTime,
  isLicenseOverused,
  mapUsbPolicy,
  normalizeSoftwareBaseName,
  resolveAuditRange,
} from '../../src/modules/endpoints/audit-utils.js';
import { evaluateLifecycle, parseBiosDate, parseLastBootDay } from '../../src/modules/endpoints/health.js';
import { createTestApp } from '../helpers.js';

const NOW = Date.parse('2026-12-08T10:00:00+08:00');
const TODAY = '2026-12-08';

describe('P7 / P8 / P9 稽核純函式與 K2 SQL 資安斷言', () => {
  it('resolveAuditRange:預設 7 天、最長 90 天、超過 30 天開 includeHistory', () => {
    const def = resolveAuditRange({}, NOW);
    assert.equal(def.from, '2026-12-02');
    assert.equal(def.to, '2026-12-08');
    assert.equal(def.days, 7);
    assert.equal(def.includeHistory, false);

    // 剛好 90 天(2026-09-10 ~ 2026-12-08)允許,且跨 30 天應開 includeHistory
    const r90 = resolveAuditRange({ from: '2026-09-10', to: '2026-12-08' }, NOW);
    assert.equal(r90.days, 90);
    assert.equal(r90.includeHistory, true);
    assert.equal(r90.fromYmd8, '20260910');
    assert.equal(r90.to17, '20261208235959999');

    // 91 天拒絕 400 NETOPS_AUDIT_RANGE_TOO_LONG
    assert.throws(
      () => resolveAuditRange({ from: '2026-09-09', to: '2026-12-08' }, NOW),
      (e: { status?: number; code?: string }) => e.status === 400 && e.code === 'NETOPS_AUDIT_RANGE_TOO_LONG',
    );
    // 非法日期或 from > to 回 400
    assert.throws(() => resolveAuditRange({ from: '2026-02-31', to: '2026-12-08' }, NOW), { status: 400 });
    assert.throws(() => resolveAuditRange({ from: '2026-12-09', to: '2026-12-08' }, NOW), { status: 400 });
  });

  it('日期轉換、LIKE 跳脫、軟體名稱去尾端版本、USB 政策與授權超用判定', () => {
    assert.equal(formatAuditDateTime('20261208', '091520123'), '2026-12-08 09:15:20');
    assert.equal(formatAuditDateTime('20261208091520123'), '2026-12-08 09:15:20');
    assert.equal(formatAuditDateTime('20261208'), '2026-12-08');
    assert.equal(formatAuditDateTime('bad'), null);

    assert.equal(escapeLike('100%_test[a]\\b'), '100\\%\\_test\\[a]\\\\b');

    assert.equal(normalizeSoftwareBaseName('Google Chrome (131.0.6778.86)'), 'Google Chrome');
    assert.equal(normalizeSoftwareBaseName('7-Zip (x64) (24.08.00.0)'), '7-Zip (x64)');
    assert.equal(normalizeSoftwareBaseName('Notepad++ (v8.7.1)'), 'Notepad++');
    assert.equal(normalizeSoftwareBaseName(''), '(未命名軟體)');

    assert.equal(mapUsbPolicy('R'), 'readonly');
    assert.equal(mapUsbPolicy('Y'), 'deny');
    assert.equal(mapUsbPolicy('N'), 'allow');
    assert.equal(mapUsbPolicy(null), 'unknown');

    // P9: 授權數 0 或 null 為未維護,不判定超用
    assert.equal(isLicenseOverused(50, 0), false);
    assert.equal(isLicenseOverused(50, null), false);
    assert.equal(isLicenseOverused(40, 40), false);
    assert.equal(isLicenseOverused(41, 40), true);
  });

  it('K2 資安斷言:P8 外傳 SQL 常數絕不含檔名、網址、檔案路徑、備份路徑或視窗標題欄位', () => {
    const forbidden = ['trans_file', 'url_address', 'filepath', 'filebakpath', 'window_title', 'windowtitle', 'title'];
    for (const [name, sqlText] of Object.entries(P8_UPLOAD_SQL_CONSTANTS)) {
      const lower = sqlText.toLowerCase();
      for (const col of forbidden) {
        assert.ok(!lower.includes(col), `P8 SQL ${name} 不可包含禁止欄位 ${col}`);
      }
      assert.ok(lower.includes('group by'), `P8 SQL ${name} 必須在 SQL 內 GROUP BY 彙總`);
    }
  });
});

describe('P10 久未重開機與機齡純函式', () => {
  it('BIOS 日期解析邊界(MM/dd/yyyy、早於 2000、晚於今天、不存在日期)', () => {
    assert.equal(parseBiosDate('03/15/2020', TODAY), '2020-03-15');
    assert.equal(parseBiosDate('3/5/2021', TODAY), '2021-03-05');
    assert.equal(parseBiosDate('2022-06-01', TODAY), '2022-06-01');
    assert.equal(parseBiosDate('02/31/2020', TODAY), null);
    assert.equal(parseBiosDate('12/31/1999', TODAY), null, '早於 2000 年視為無法判斷');
    assert.equal(parseBiosDate('12/09/2026', TODAY), null, '晚於今天視為無法判斷');
    assert.equal(parseBiosDate('invalid', TODAY), null);
    assert.equal(parseLastBootDay('20261108080000000', TODAY), '2026-11-08');
    assert.equal(parseLastBootDay('20261209080000000', TODAY), null, '未來開機日回 null');
  });

  it('久未重開機(≥30 天)與機齡(≥5 年);Agent 逾時未回報不算久未重開機', () => {
    // 剛好 30 天(2026-11-08 → 2026-12-08)
    const d30 = evaluateLifecycle({ lastBoot: '20261108080000000', agentStale: false, biosDate: '12/01/2021' }, TODAY);
    assert.equal(d30.uptimeDays, 30);
    assert.equal(d30.longUptime, true);
    assert.equal(d30.biosDate, '2021-12-01');
    assert.ok((d30.machineAgeYears ?? 0) >= 5);
    assert.equal(d30.replaceAge, true);

    // 29 天不算久未重開機
    const d29 = evaluateLifecycle({ lastBoot: '20261109080000000', agentStale: false, biosDate: '06/01/2024' }, TODAY);
    assert.equal(d29.uptimeDays, 29);
    assert.equal(d29.longUptime, false);
    assert.equal(d29.replaceAge, false);

    // Agent 已逾時未回報:開機天數回 null(無法判斷),不算久未重開機
    const stale = evaluateLifecycle({ lastBoot: '20260101080000000', agentStale: true, biosDate: 'bad' }, TODAY);
    assert.equal(stale.uptimeDays, null);
    assert.equal(stale.longUptime, false);
    assert.equal(stale.biosDate, null);
    assert.equal(stale.machineAgeYears, null);
    assert.equal(stale.replaceAge, false);
  });
});

describe('P7 / P8 / P9 端點稽核 API 整合', () => {
  it('USB、軟體異動、外傳統計、軟體授權與錯誤處理(400 / 424 / 503)', async () => {
    let failErr: Error | null = null;
    let licReads = 0;
    const mockAudit: SmartItAuditSource = {
      async usb() {
        if (failErr) throw failErr;
        return {
          cards: { insertCount: 3, computerCount: 2, portableCount: 1 },
          total: 1,
          rows: [
            {
              serial: 's-1',
              computerName: 'PC-01',
              userId: 'SYSTEM',
              lastUserId: 'S112009',
              auditDate: '20261208',
              auditTime: '093000000',
              changeType: 'Portable ADD',
              deviceName: 'Kingston USB',
              volSerial: 'ABCD-1234',
              denyExternal: 'R',
            },
          ],
          topComputers: [{ serial: 's-1', computerName: 'PC-01', count: 3 }],
          topUsers: [{ userId: 'S112009', count: 3 }],
          people: [{ employeeId: 'S112009', name: '王網管', deptCode: 'D1', deptName: '資訊部' }],
        };
      },
      async softwareChanges() {
        if (failErr) throw failErr;
        return {
          cards: { addCount: 5, removeCount: 1, computerCount: 2 },
          total: 1,
          rows: [
            {
              serial: 's-1',
              computerName: 'PC-01',
              userId: 'S112009',
              lastUserId: 'S112009',
              changeDate: '20261208',
              changeTime: '100000',
              changeType: 'SOFTWARE_CHANGE_TYPE_ADD',
              softwareName: 'Google Chrome (131.0.6778.86)',
              publisher: 'Google LLC',
            },
          ],
          topInstalledRaw: [
            { softwareName: 'Google Chrome (131.0.6778.86)', count: 3 },
            { softwareName: 'Google Chrome (131.0.6778.109)', count: 2 },
          ],
          people: [{ employeeId: 'S112009', name: '王網管', deptCode: 'D1', deptName: '資訊部' }],
        };
      },
      async uploads() {
        if (failErr) throw failErr;
        return {
          rows: [
            { day: '20261208', serial: 's-1', computerName: 'PC-01', userId: 'S112009', lastUserId: 'S112009', source: 'im', channel: 'WeChat', count: 10, bytes: 60 * 1024 * 1024 },
            { day: '20261208', serial: 's-1', computerName: 'PC-01', userId: 'S112009', lastUserId: 'S112009', source: 'web', channel: 'Chrome', count: 5, bytes: 50 * 1024 * 1024 },
          ],
          people: [{ employeeId: 'S112009', name: '王網管', deptCode: 'D1', deptName: '資訊部' }],
        };
      },
      async licenseSnapshot() {
        if (failErr) throw failErr;
        licReads++;
        return {
          authorized: [
            { key: 'vs-1', name: 'Office 2021', authorizeType: 'CopyrightSoftware', licenseCount: 10, installedPcs: 12, assignedLicenses: 10 },
            { key: 'vs-2', name: '7-Zip', authorizeType: 'FreeSoftware', licenseCount: 0, installedPcs: 100, assignedLicenses: 0 },
          ],
          uncategorized: [
            { softwareName: 'InternalTool', publisher: 'GSMC', installedPcs: 8 },
          ],
        };
      },
      async softwareComputers() {
        if (failErr) throw failErr;
        return {
          rows: [
            { serial: 's-1', computerName: 'PC-01', ip: '10.1.1.1', userId: 'S112009', lastUserId: 'S112009', softwareName: 'Office 2021', version: '16.0', installDate: '20250101' },
          ],
          people: [{ employeeId: 'S112009', name: '王網管', deptCode: 'D1', deptName: '資訊部' }],
        };
      },
    };

    const t = await createTestApp({ endpoints: { auditSource: mockAudit, now: () => NOW, bulkUploadMbPerDay: 100 } });
    try {
      // P7 USB + SYSTEM fallback to lastUserId + CSV
      const usb = (await t.call({ url: '/v1/endpoint-audit/usb?from=2026-12-01&to=2026-12-08' })).json();
      assert.equal(usb.cards.insertCount, 3);
      assert.equal(usb.items[0].user.name, '王網管');
      assert.equal(usb.items[0].usbPolicy, 'readonly');
      const usbCsv = await t.call({ url: '/v1/endpoint-audit/usb/export?from=2026-12-01&to=2026-12-08' });
      assert.equal(usbCsv.statusCode, 200);
      assert.ok(usbCsv.body.startsWith('\uFEFF時間,電腦名稱'));

      // 超過 90 天回 400
      const tooLong = await t.call({ url: '/v1/endpoint-audit/usb?from=2026-08-01&to=2026-12-08' });
      assert.equal(tooLong.statusCode, 400);
      assert.equal(tooLong.json().code, 'NETOPS_AUDIT_RANGE_TOO_LONG');

      // P7 軟體異動 Top 20 去版本號合併
      const sw = (await t.call({ url: '/v1/endpoint-audit/software-changes' })).json();
      assert.deepEqual(sw.topInstalled, [{ name: 'Google Chrome', count: 5 }]);

      // P8 外傳統計:單日 60 + 50 = 110 MB ≥ 100 MB → isBulk = true;回應與 CSV 不含檔名/網址/路徑
      const up = await t.call({ url: '/v1/endpoint-audit/uploads?sort=bytes' });
      assert.equal(up.statusCode, 200);
      const upJson = up.json();
      assert.equal(upJson.cards.totalCount, 15);
      assert.equal(upJson.cards.bulkUserCount, 1);
      assert.equal(upJson.topUsers[0].isBulk, true);
      assert.ok(!/trans_file|url_address|filepath|filebakpath/i.test(up.body));
      const upCsv = await t.call({ url: '/v1/endpoint-audit/uploads/export?scope=users' });
      assert.equal(upCsv.statusCode, 200);
      assert.ok(upCsv.body.startsWith('\uFEFF使用者帳號,姓名,部門'));

      // P9 軟體授權:0 授權為未維護(不判超用)、12 > 10 判超用、15 分鐘獨立快取
      const lic = (await t.call({ url: '/v1/endpoint-audit/licenses' })).json();
      assert.equal(lic.authorized[0].overused, true);
      assert.equal(lic.authorized[1].licenseUnmaintained, true);
      assert.equal(lic.authorized[1].overused, false);
      assert.equal(lic.uncategorized.items[0].softwareName, 'InternalTool');
      await t.call({ url: '/v1/endpoint-audit/licenses' });
      assert.equal(licReads, 1, '15 分鐘內應命中獨立快取');

      const pcs = (await t.call({ url: '/v1/endpoint-audit/licenses/computers?kind=authorized&key=vs-1' })).json();
      assert.equal(pcs.items.length, 1);
      assert.equal(pcs.items[0].installDate, '2025-01-01');

      // SmartIT 異常回 424(不回 5xx)
      failErr = new SmartItDbError('timeout', 'SmartIT 逾時');
      const r424 = await t.call({ url: '/v1/endpoint-audit/usb' });
      assert.equal(r424.statusCode, 424);
      assert.equal(r424.json().code, 'NETOPS_SMARTIT_UNAVAILABLE');
      failErr = null;
    } finally {
      await t.close();
    }

    // SmartIT 未設定回 503
    const tDisabled = await createTestApp({ endpoints: { auditSource: null } });
    try {
      const r503 = await tDisabled.call({ url: '/v1/endpoint-audit/usb' });
      assert.equal(r503.statusCode, 503);
      assert.equal(r503.json().code, 'NETOPS_SMARTIT_DISABLED');
    } finally {
      await tDisabled.close();
    }
  });
});
