/**
 * SmartIT 第 3 批(P7 USB/軟體異動、P8 外傳檔案統計、P9 軟體授權、P10 久未重開機與機齡)單元測試:
 *   - 純函式邊界:期間(7 天預設 / 90 天上限 / 30 天 history 門檻)、日期解析、LIKE 跳脫、軟體名稱正規化、P10 BIOS 與開機天數
 *   - 資安斷言(K2):P8 SQL 常數絕不含 trans_file / url_address / filepath / filebakpath / title
 *   - API 整合:權限標記、分頁、匯出 CSV、P9 授權數 0 顯示未維護不判超用、SmartIT 異常回 424 / 停用回 503
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SmartItDbError } from '../../src/infra/mssql/smartit.js';
import { MAX_AUDIT_EXPORT_ROWS, P7_AUDIT_SQL_CONSTANTS, P8_UPLOAD_SQL_CONSTANTS, type SmartItAuditSource } from '../../src/infra/mssql/smartit-audit.js';
import {
  escapeLike,
  formatAuditDateTime,
  isLicenseOverused,
  mapUsbPolicy,
  normalizeSoftwareBaseName,
  resolveAuditRange,
} from '../../src/modules/endpoints/audit-utils.js';
import { evaluateLifecycle, parseBiosDate, parseLastBootDay } from '../../src/modules/endpoints/health.js';
import { sqlErrorDetail } from '../../src/modules/endpoints/audit-service.js';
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

    // 剛好 29 天前(2026-11-09)不算 history;剛好 30 天前(2026-11-08)才開 includeHistory
    const r29 = resolveAuditRange({ from: '2026-11-09', to: '2026-12-08' }, NOW);
    assert.equal(r29.includeHistory, false, '距今 29 天應只查 current');
    const r30 = resolveAuditRange({ from: '2026-11-08', to: '2026-12-08' }, NOW);
    assert.equal(r30.includeHistory, true, '距今 30 天應 UNION ALL _history');

    // 91 天拒絕 400 NETOPS_AUDIT_RANGE_TOO_LONG(含起訖共 90 天文案與實際天數)
    assert.throws(
      () => resolveAuditRange({ from: '2026-09-09', to: '2026-12-08' }, NOW),
      (e: { status?: number; code?: string; message?: string }) =>
        e.status === 400 && e.code === 'NETOPS_AUDIT_RANGE_TOO_LONG' && Boolean(e.message?.includes('含起訖共 90 天')) && Boolean(e.message?.includes('91')),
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

  it('M1 / M3 / M4 / L SQL 常數檢查:無 TOP 200 截斷、唯一排序鍵、匯出 TOP (10001) 與 UNION ALL 雙邊日期條件', () => {
    // M1: 軟體 Top 20 SQL 不得有 TOP 200 預先截斷
    assert.ok(!/\btop\s*\(?\s*200\b/i.test(P7_AUDIT_SQL_CONSTANTS.swTopInstalled), 'SW_TOP_INSTALLED_SQL 不可有 TOP 200');
    // M3: 分頁排序含唯一鍵(smartit_serial + 裝置/軟體名稱)
    assert.match(P7_AUDIT_SQL_CONSTANTS.usbListPage, /ORDER BY c\.audit_date DESC, c\.audit_time DESC, c\.smartit_serial ASC/i);
    assert.match(P7_AUDIT_SQL_CONSTANTS.usbListPage, /c\.devicename ASC, c\.volserial ASC/i);
    assert.match(P7_AUDIT_SQL_CONSTANTS.swListPage, /ORDER BY c\.change_date DESC, c\.change_time DESC, c\.smartit_serial ASC/i);
    assert.match(P7_AUDIT_SQL_CONSTANTS.swListPage, /c\.software_name ASC/i);
    // M4: 匯出查 TOP (10001) 供超限判定
    assert.ok(P7_AUDIT_SQL_CONSTANTS.usbListExport.includes(`TOP (${MAX_AUDIT_EXPORT_ROWS + 1})`));
    assert.ok(P7_AUDIT_SQL_CONSTANTS.swListExport.includes(`TOP (${MAX_AUDIT_EXPORT_ROWS + 1})`));
    // L: UNION ALL 兩半皆有日期條件(避免全表掃描)
    for (const [label, sqlText] of [
      ['USB', P7_AUDIT_SQL_CONSTANTS.usbSrcWithHistory],
      ['SW', P7_AUDIT_SQL_CONSTANTS.swSrcWithHistory],
      ['P8 IM', P8_UPLOAD_SQL_CONSTANTS.imWithHistory],
      ['P8 WEB', P8_UPLOAD_SQL_CONSTANTS.webWithHistory],
    ] as const) {
      const halves = sqlText.split(/UNION ALL/i);
      assert.equal(halves.length, 2, `${label} 應有 UNION ALL 兩半`);
      for (const h of halves) {
        assert.match(h, /WHERE[\s\S]*>= @from/i, `${label} UNION ALL 每一半皆須帶起始日期條件`);
        assert.match(h, /<= @to/i, `${label} UNION ALL 每一半皆須帶結束日期條件`);
      }
    }
  });

  it('驗收 F1:日誌表的電腦名稱欄位是 computer_name(只有 dbo.smartit 是 computername)', () => {
    // 2026-12-08 測試區實查 INFORMATION_SCHEMA:system_change / software_change / im_trans_log / web_upload_backup_log(含 _history)
    // 只有 computer_name;用 computername 會讓 SQL Server 回 Invalid column name,稽核 API 全回 424
    const all = { ...P7_AUDIT_SQL_CONSTANTS, ...P8_UPLOAD_SQL_CONSTANTS };
    for (const [name, sqlText] of Object.entries(all)) {
      // 來源子查詢(直接 FROM 日誌表的 SELECT)不得出現裸的 computername
      for (const m of sqlText.matchAll(/SELECT((?:(?!SELECT)[\s\S])*?)FROM dbo\.(system_change|software_change|im_trans_log|web_upload_backup_log)(_history)?\b/gi)) {
        const cols = m[1]!.replace(/computer_name AS computername/gi, '').replace(/\bAS computername\b/gi, '');
        assert.ok(!/(?<![.\w])computername\b/i.test(cols), `${name}:FROM dbo.${m[2]}${m[3] ?? ''} 的 SELECT 不可直接用 computername`);
        assert.ok(!/\bl\.computername\b/i.test(cols), `${name}:直接讀 dbo.${m[2]} 時要用 l.computer_name`);
      }
    }
    assert.match(P8_UPLOAD_SQL_CONSTANTS.imCurrent, /l\.computer_name/);
    assert.match(P7_AUDIT_SQL_CONSTANTS.usbSrcWithHistory, /computer_name AS computername/);
  });

  it('驗收 F1:sqlErrorDetail 記錯誤編號與訊息,單引號內的值遮蔽', () => {
    const cause = Object.assign(new Error("Conversion failed when converting the nvarchar value 'S123456' to data type int."), { number: 245 });
    const d = sqlErrorDetail(new SmartItDbError('query', 'SmartIT 資料庫查詢失敗', { cause }));
    assert.equal(d.sqlNumber, 245);
    assert.ok(d.sqlMessage?.includes("'…'"));
    assert.ok(!d.sqlMessage?.includes('S123456'), '資料值不可進 log');
    assert.deepEqual(sqlErrorDetail(null), {});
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

  it('M2 機齡門檻以未進位值比較:4.95 年與 4.99 年顯示 5.0 但不判汰換,滿 5.0 年才判汰換', () => {
    // TODAY = 2026-12-08;5 * 365.25 = 1826.25 天
    // 1808 天 = 4.95003 年(顯示進位 5.0) → 未滿 5 年,replaceAge 必須為 false
    const y495 = evaluateLifecycle({ lastBoot: null, agentStale: false, biosDate: '12/26/2021' }, TODAY);
    assert.equal(y495.machineAgeYears, 5.0);
    assert.equal(y495.replaceAge, false, '4.95 年不得因進位成 5.0 而判汰換');

    // 1824 天 = 4.99384 年(顯示進位 5.0) → 未滿 5 年,replaceAge 必須為 false
    const y499 = evaluateLifecycle({ lastBoot: null, agentStale: false, biosDate: '12/10/2021' }, TODAY);
    assert.equal(y499.machineAgeYears, 5.0);
    assert.equal(y499.replaceAge, false, '4.99 年不得判汰換');

    // 1827 天 = 5.00205 年 → 滿 5 年,replaceAge 為 true
    const y500 = evaluateLifecycle({ lastBoot: null, agentStale: false, biosDate: '12/07/2021' }, TODAY);
    assert.equal(y500.machineAgeYears, 5.0);
    assert.equal(y500.replaceAge, true, '滿 5.0 年才判汰換');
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

  it('M1 多版本軟體合併排名(>200 筆原名不低估)、M4 匯出超過 10,000 筆回 422、L 授權快照冷卻 429 帶 retryAfter', async () => {
    let clock = NOW;
    const hugeUsbRows = Array.from({ length: MAX_AUDIT_EXPORT_ROWS + 1 }, (_, i) => ({
      serial: `s-${i}`,
      computerName: `PC-${i}`,
      userId: 'S112009',
      lastUserId: 'S112009',
      auditDate: '20261208',
      auditTime: '090000',
      changeType: 'USB ADD',
      deviceName: 'USB',
      volSerial: `V-${i}`,
      denyExternal: 'R',
    }));
    const hugeSwRows = Array.from({ length: MAX_AUDIT_EXPORT_ROWS + 1 }, (_, i) => ({
      serial: `s-${i}`,
      computerName: `PC-${i}`,
      userId: 'S112009',
      lastUserId: 'S112009',
      changeDate: '20261208',
      changeTime: '090000',
      changeType: 'SOFTWARE_CHANGE_TYPE_ADD',
      softwareName: `App-${i}`,
      publisher: 'Pub',
    }));
    // 210 個其他軟體(各 2 次) + 30 個不同版本 Chrome(各 1 次 → 合併後 30 次應排第 1)
    const manyVersionRaw = [
      ...Array.from({ length: 210 }, (_, i) => ({ softwareName: `OtherApp-${i} (1.0)`, count: 2 })),
      ...Array.from({ length: 30 }, (_, i) => ({ softwareName: `Google Chrome (131.0.6778.${i})`, count: 1 })),
    ];

    let licCalls = 0;
    const mockAudit: SmartItAuditSource = {
      async usb({ forExport }) {
        return {
          cards: { insertCount: 0, computerCount: 0, portableCount: 0 },
          total: forExport ? hugeUsbRows.length : 0,
          rows: forExport ? hugeUsbRows : [],
          topComputers: [],
          topUsers: [],
          people: [],
        };
      },
      async softwareChanges({ forExport }) {
        return {
          cards: { addCount: 450, removeCount: 0, computerCount: 50 },
          total: forExport ? hugeSwRows.length : 0,
          rows: forExport ? hugeSwRows : [],
          topInstalledRaw: manyVersionRaw,
          people: [],
        };
      },
      async uploads() {
        return { rows: [], people: [] };
      },
      async licenseSnapshot() {
        licCalls++;
        return { authorized: [], uncategorized: [] };
      },
      async softwareComputers() {
        return { rows: [], people: [] };
      },
    };

    const t = await createTestApp({ endpoints: { auditSource: mockAudit, now: () => clock } });
    try {
      // M1: 超過 200 個原始版本列時 Chrome 合併後正確排第 1(30 次)
      const sw = (await t.call({ url: '/v1/endpoint-audit/software-changes' })).json();
      assert.equal(sw.topInstalled.length, 20);
      assert.deepEqual(sw.topInstalled[0], { name: 'Google Chrome', count: 30 });

      // M4: USB 與軟體異動匯出超過 10,000 筆皆回 422 NETOPS_EXPORT_TOO_LARGE(不得靜默截斷;與 AD 匯出統一)
      const usbExp = await t.call({ url: '/v1/endpoint-audit/usb/export' });
      assert.equal(usbExp.statusCode, 422);
      assert.equal(usbExp.json().code, 'NETOPS_EXPORT_TOO_LARGE');

      const swExp = await t.call({ url: '/v1/endpoint-audit/software-changes/export' });
      assert.equal(swExp.statusCode, 422);
      assert.equal(swExp.json().code, 'NETOPS_EXPORT_TOO_LARGE');

      // L: 授權快照初次讀取後，冷卻期間內 refresh=true 回 429 NETOPS_ENDPOINT_TOO_SOON 並帶 details.retryAfter；冷卻過後允許重整
      const l1 = await t.call({ url: '/v1/endpoint-audit/licenses' });
      assert.equal(l1.statusCode, 200);
      assert.equal(licCalls, 1);

      clock += 10_000;
      const l2 = await t.call({ url: '/v1/endpoint-audit/licenses?refresh=true' });
      assert.equal(l2.statusCode, 429);
      const l2Body = l2.json();
      assert.equal(l2Body.code, 'NETOPS_ENDPOINT_TOO_SOON');
      assert.equal(l2Body.details?.retryAfter, 50);
      assert.equal(licCalls, 1);

      clock += 60_000;
      const l3 = await t.call({ url: '/v1/endpoint-audit/licenses?refresh=true' });
      assert.equal(l3.statusCode, 200);
      assert.equal(licCalls, 2);
    } finally {
      await t.close();
    }
  });
});
