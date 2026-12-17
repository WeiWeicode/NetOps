/**
 * NS-8 群暉 NAS 偵測規則與設定降級單元測試(docs/NAS-SYSLOG-PLAN.md §5、NQ5、NQ6、NQ12、NQ17、!333 S2)。
 * 全部使用 RFC 5737 假 IP 與假帳號,不含任何真實環境名單。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  NasHeatRow,
  NasRuleAdFailEvent,
  NasRuleAuthEvent,
  NasRuleConfigEvent,
  NasRuleCreateCodeBucket,
  NasRuleCreateFileOp,
  NasRuleFile5mRow,
} from '../../src/infra/clickhouse/nas-reader.js';
import {
  aggregateCodeCreateOps,
  buildRuleCatalog,
  evaluateNasRules,
  inspectCreatedFilePath,
  isOffHours,
  isPathInPackageDir,
  matchWildcardIgnoreCase,
  NAS_RULE_DEFINITIONS,
  type NasRuleEvalInput,
} from '../../src/modules/nas/rules.js';
import { buildListStatus, defaultNasConfig, ipMatchesCidrList, parseIpv4Cidr, validateNasConfig } from '../../src/modules/nas/settings.js';

// 2026-12-15 星期二 10:00:00+08:00(上班時段)
const WORK_T = Date.parse('2026-12-15T10:00:00+08:00');
// 2026-12-15 星期二 22:00:00+08:00(非上班時段)
const OFF_T = Date.parse('2026-12-15T22:00:00+08:00');
// 2026-12-19 星期六 11:00:00+08:00(週末)
const WEEKEND_T = Date.parse('2026-12-19T11:00:00+08:00');

function baseInput(overrides: Partial<NasRuleEvalInput> = {}): NasRuleEvalInput {
  return {
    fromMs: WORK_T - 2 * 3600_000,
    toMs: WORK_T + 2 * 3600_000,
    nowMs: WORK_T + 3600_000,
    config: defaultNasConfig(),
    authEvents: [],
    configEvents: [],
    file5m: [],
    sensitiveFileHours: [],
    heat5m: [],
    adFailEvents: [],
    hostLastReceived: [],
    ...overrides,
  };
}

describe('NAS 設定格式驗證與清單狀態(NQ5)', () => {
  it('空清單預設值全部標示為「未設定」', () => {
    const cfg = defaultNasConfig();
    const st = buildListStatus(cfg);
    for (const k of ['sensitiveShares', 'adminAccounts', 'serviceAccounts', 'itAdminIps', 'allowedPackages', 'expectedBackupJobs'] as const) {
      assert.equal(st[k].configured, false);
      assert.equal(st[k].status, 'unset');
      assert.equal(st[k].label, '未設定');
    }
  });

  it('正確驗證五類清單與格式錯誤回報', () => {
    const ok = validateNasConfig({
      sensitiveShares: ['/Finance-Test/', 'HR_Test'],
      adminAccounts: ['DEMO\\Admin01', 'localadmin'],
      serviceAccounts: ['DEMO\\svc-backup'],
      itAdminIps: ['192.0.2.10', '198.51.100.0/24'],
      allowedPackages: ['Hyper Backup', 'Active Backup'],
      expectedBackupJobs: ['Daily-Test-Job'],
      offHours: { startHour: 20, endHour: 7, holidays: ['2026-12-25'] },
      thresholds: { 'NA-1': 12, 'NF-2': 300 },
      clockSkewSec: 120,
      adCorrelationEnabled: true,
      fileLogSilentEnabled: true,
      maintenanceUntil: '2026-12-15T23:00:00+08:00',
    });
    assert.equal(ok.errors.length, 0);
    assert.deepEqual(ok.config?.sensitiveShares, ['Finance-Test', 'HR_Test']);
    assert.deepEqual(ok.config?.adminAccounts, ['DEMO\\admin01', 'localadmin']);
    assert.deepEqual(ok.config?.itAdminIps, ['192.0.2.10', '198.51.100.0/24']);
    assert.equal(ok.config?.adCorrelationEnabled, true);
    assert.equal(ok.config?.fileLogSilentEnabled, true);
    assert.equal(ipMatchesCidrList('198.51.100.55', ok.config!.itAdminIps), true);
    assert.equal(ipMatchesCidrList('203.0.113.5', ok.config!.itAdminIps), false);
    assert.equal(parseIpv4Cidr('999.0.0.1/24'), null);

    const bad = validateNasConfig({
      sensitiveShares: ['../escape', 'sub/path'],
      adminAccounts: ['bad account with space'],
      itAdminIps: ['192.0.2.1/40', 'not-an-ip'],
      allowedPackages: ['bad\u0001pkg'],
      expectedBackupJobs: [''],
      offHours: { startHour: 25, endHour: -1, holidays: ['2026-02-30'] },
      thresholds: { UNKNOWN_RULE: 5, 'NA-1': 0 },
      maintenanceUntil: 'not-iso',
      clockSkewSec: 999,
      adCorrelationEnabled: 'yes',
      fileLogSilentEnabled: 1,
    });
    assert.equal(bad.config, null);
    assert.ok(bad.errors.some((e) => e.field === 'sensitiveShares[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'sensitiveShares[1]'));
    assert.ok(bad.errors.some((e) => e.field === 'adminAccounts[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'itAdminIps[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'allowedPackages[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'expectedBackupJobs[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'offHours.holidays[0]'));
    assert.ok(bad.errors.some((e) => e.field === 'thresholds.UNKNOWN_RULE'));
    assert.ok(bad.errors.some((e) => e.field === 'maintenanceUntil'));
    assert.ok(bad.errors.some((e) => e.field === 'clockSkewSec'));
    assert.ok(bad.errors.some((e) => e.field === 'adCorrelationEnabled'));
    assert.ok(bad.errors.some((e) => e.field === 'fileLogSilentEnabled'));
  });

  it('非上班時段判定涵蓋平日下班、週末與國定假日(NQ12)', () => {
    const oh = { startHour: 20, endHour: 7, holidays: ['2026-12-15'] };
    assert.equal(isOffHours(WORK_T, { startHour: 20, endHour: 7, holidays: [] }), false);
    assert.equal(isOffHours(OFF_T, { startHour: 20, endHour: 7, holidays: [] }), true);
    assert.equal(isOffHours(Date.parse('2026-12-15T06:59:00+08:00'), { startHour: 20, endHour: 7, holidays: [] }), true);
    assert.equal(isOffHours(Date.parse('2026-12-15T07:00:00+08:00'), { startHour: 20, endHour: 7, holidays: [] }), false);
    assert.equal(isOffHours(WEEKEND_T, { startHour: 20, endHour: 7, holidays: [] }), true);
    assert.equal(isOffHours(WORK_T, oh), true); // 國定假日
  });

  it('規則目錄含全部 32 條規則並正確標示 NQ26 no-source、pending-sample、B1/B3/N1 狀態與清單切換', () => {
    assert.equal(NAS_RULE_DEFINITIONS.length, 32);
    const emptyCat = buildRuleCatalog(defaultNasConfig());
    // B1: 2026-12-17 新增 Create 後，NF-3 / NF-4 恢復為 ready，僅 NF-5（Read）為 no-source
    const noSource = emptyCat.filter((r) => r.sampleStatus === 'no-source');
    assert.deepEqual(noSource.map((r) => r.code), ['NF-5']);
    for (const r of noSource) {
      assert.equal(r.effectiveStatus, 'no-source');
      assert.equal(r.statusLabel, '不收集（需求方決定不開）');
    }
    assert.equal(emptyCat.find((r) => r.code === 'NF-3')?.sampleStatus, 'ready');
    assert.equal(emptyCat.find((r) => r.code === 'NF-3')?.title, '短時間跨多資料夾大量建立檔案');
    assert.equal(emptyCat.find((r) => r.code === 'NF-4')?.sampleStatus, 'ready');
    assert.equal(emptyCat.find((r) => r.code === 'NF-8')?.effectiveStatus, 'active');
    assert.equal(emptyCat.find((r) => r.code === 'NF-9')?.effectiveStatus, 'active');
    const nf9OffCfg = defaultNasConfig();
    nf9OffCfg.codeBurstEnabled = false;
    assert.equal(buildRuleCatalog(nf9OffCfg).find((r) => r.code === 'NF-9')?.effectiveStatus, 'disabled');
    assert.equal(buildRuleCatalog(nf9OffCfg).find((r) => r.code === 'NF-9')?.statusLabel, '停用');
    const pending = emptyCat.filter((r) => r.sampleStatus === 'pending-sample');
    assert.equal(pending.length, 15);
    // B1: 預設 adCorrelationEnabled=false → NA-1 ~ NA-3 標「部分啟用（AD 對應待實測）」
    for (const code of ['NA-1', 'NA-2', 'NA-3']) {
      assert.equal(emptyCat.find((r) => r.code === code)?.statusLabel, '部分啟用（AD 對應待實測）');
    }
    // B3: 預設 fileLogSilentEnabled=false → NF-7 標「停用」
    const nf7Off = emptyCat.find((r) => r.code === 'NF-7');
    assert.equal(nf7Off?.effectiveStatus, 'disabled');
    assert.equal(nf7Off?.statusLabel, '停用');
    assert.ok(nf7Off?.missingSampleNote?.includes('NB-7'));
    // N1: NA-8 為部分啟用且採白話說明（不含內部代號）
    const na8 = emptyCat.find((r) => r.code === 'NA-8');
    assert.equal(na8?.sampleStatus, 'partial');
    assert.ok(na8?.statusLabel.startsWith('部分啟用'));
    assert.ok((na8?.missingSampleNote ?? '').includes('VPN'));
    // NQ26: NF-1 與 NF-6 為 ready，不再寫待離峰/read 待開啟；NC-3 分開說明 ACL 與共用資料夾權限
    const nf1 = emptyCat.find((r) => r.code === 'NF-1');
    assert.equal(nf1?.sampleStatus, 'ready');
    assert.equal(nf1?.effectiveStatus, 'degraded');
    assert.ok(!(nf1?.missingSampleNote ?? '').includes('離峰'));
    const nf6 = emptyCat.find((r) => r.code === 'NF-6');
    assert.equal(nf6?.sampleStatus, 'ready');
    assert.ok(!(nf6?.missingSampleNote ?? '').includes('read 待'));
    const nc3 = emptyCat.find((r) => r.code === 'NC-3');
    assert.equal(nc3?.sampleStatus, 'pending-sample');
    assert.ok(nc3?.missingSampleNote?.includes('ACL') && nc3?.missingSampleNote?.includes('共用資料夾權限'));

    assert.equal(emptyCat.find((r) => r.code === 'NA-6')?.effectiveStatus, 'disabled-unset');
    assert.equal(emptyCat.find((r) => r.code === 'NF-5')?.effectiveStatus, 'no-source');
    assert.equal(emptyCat.find((r) => r.code === 'NF-5')?.configStatus, 'unset');
    assert.equal(emptyCat.find((r) => r.code === 'NB-4')?.configStatus, 'unset');
    assert.equal(emptyCat.find((r) => r.code === 'NB-5')?.configStatus, 'unset');

    const filled = defaultNasConfig();
    filled.sensitiveShares = ['Finance-Test'];
    filled.adminAccounts = ['localadmin'];
    filled.serviceAccounts = ['DEMO\\svc-sync'];
    filled.itAdminIps = ['192.0.2.0/24'];
    filled.allowedPackages = ['Hyper Backup'];
    filled.expectedBackupJobs = ['Nightly-Job'];
    filled.adCorrelationEnabled = true;
    filled.fileLogSilentEnabled = true;
    const filledCat = buildRuleCatalog(filled);
    assert.equal(filledCat.find((r) => r.code === 'NA-6')?.effectiveStatus, 'active');
    assert.equal(filledCat.find((r) => r.code === 'NF-1')?.effectiveStatus, 'active');
    assert.equal(filledCat.find((r) => r.code === 'NF-6')?.effectiveStatus, 'active');
    assert.equal(filledCat.find((r) => r.code === 'NF-7')?.effectiveStatus, 'active');
    assert.equal(filledCat.find((r) => r.code === 'NF-7')?.statusLabel, '啟用');
    assert.equal(filledCat.find((r) => r.code === 'NA-1')?.statusLabel, '部分啟用');
    assert.equal(filledCat.find((r) => r.code === 'NA-8')?.statusLabel, '部分啟用');
    assert.equal(filledCat.find((r) => r.code === 'NF-5')?.configStatus, 'configured');
    assert.equal(filledCat.find((r) => r.code === 'NB-4')?.configStatus, 'configured');
    assert.equal(filledCat.find((r) => r.code === 'NB-5')?.configStatus, 'configured');
  });

  it('A4: 規則目錄所有對外文字不含 NQ*、D*、NS-* 等內部代號', () => {
    const internalCodeRe = /\bNQ\d+|\bD\d+\b|\bNS-\d+\b/;
    const configs = [
      defaultNasConfig(),
      {
        ...defaultNasConfig(),
        sensitiveShares: ['Finance-Test'],
        adminAccounts: ['DEMO\\admin01'],
        serviceAccounts: ['DEMO\\svc01'],
        itAdminIps: ['192.0.2.10'],
        allowedPackages: ['Hyper Backup'],
        expectedBackupJobs: ['Daily-Job'],
        adCorrelationEnabled: true,
        fileLogSilentEnabled: true,
      },
    ];
    for (const cfg of configs) {
      const catalog = buildRuleCatalog(cfg);
      for (const entry of catalog) {
        const fields = [
          entry.title,
          entry.statusLabel,
          entry.missingSampleNote ?? '',
          entry.whenConfiguredNote ?? '',
        ];
        for (const text of fields) {
          assert.equal(
            internalCodeRe.test(text),
            false,
            `規則 ${entry.code} 對外文字不應含內部代號：${text}`,
          );
        }
      }
    }
  });
});

describe('NAS 偵測規則判斷(門檻邊界、白名單、NQ5 降級、NQ17 AD 關聯)', () => {
  it('NA-1: 剛好未超過(9 次)不觸發、剛好達門檻(10 次)觸發 high，連續 5m 窗合併為 1 筆', () => {
    const mkFail = (n: number, startMs: number): NasRuleAuthEvent[] =>
      Array.from({ length: n }, (_, i) => ({
        eventTime: startMs + i * 1000,
        host: 'TEST-NAS',
        action: 'login_fail',
        protocol: 'dsm',
        eventId: '0x0015',
        account: 'user01',
        accountType: 'local',
        isAdmin: false,
        srcIp: '192.0.2.10',
        target: 'DSM',
        result: 'failure',
      }));

    const below = evaluateNasRules(baseInput({ authEvents: mkFail(9, WORK_T) }));
    assert.equal(below.findings.filter((f) => f.rule === 'NA-1').length, 0);

    const exact = evaluateNasRules(baseInput({ authEvents: mkFail(10, WORK_T) }));
    const na1 = exact.findings.filter((f) => f.rule === 'NA-1');
    assert.equal(na1.length, 1);
    assert.equal(na1[0]!.severity, 'high');
    assert.equal(na1[0]!.count, 10);
    assert.equal(na1[0]!.correlation, undefined);
    // NS-10 §3.1: adCorrelationEnabled=false 時說明在 notes，incompleteReasons 保持空陣列
    assert.equal(na1[0]!.dataComplete, true);
    assert.deepEqual(na1[0]!.incompleteReasons, []);
    assert.ok(na1[0]!.notes?.some((n) => n.includes('AD 4625/4771 對應預設關閉')));
    assert.deepEqual(exact.incompleteReasons, []);
    assert.ok(exact.notes.some((n) => n.includes('AD 4625/4771 對應預設關閉')));

    // 兩個連續 5 分鐘窗合併為 1 筆
    const merged = evaluateNasRules(baseInput({ authEvents: [...mkFail(10, WORK_T), ...mkFail(10, WORK_T + 5 * 60_000)] }));
    const na1Merged = merged.findings.filter((f) => f.rule === 'NA-1');
    assert.equal(na1Merged.length, 1);
    assert.equal(na1Merged[0]!.count, 20);
  });

  it('NA-1 / NQ17 (B1): 預設關閉不計入 AD；開啟後嚴格比對 ±skewMs 與 file5m [bucket-skew, bucket+5m+skew]；AD 查不到標示不完整', () => {
    const nasShareAccess: NasRuleAuthEvent = {
      eventTime: WORK_T + 60_000,
      host: 'TEST-NAS',
      action: 'share_access',
      protocol: 'smb',
      eventId: '0x0004',
      account: 'DEMO\\user01',
      accountType: 'ad',
      isAdmin: false,
      srcIp: '192.0.2.20',
      target: 'SHARE01',
      result: 'success',
    };
    const mkAdFails = (baseTime: number, ip = '192.0.2.20'): NasRuleAdFailEvent[] =>
      Array.from({ length: 10 }, (_, i) => ({
        eventTime: baseTime + i * 100,
        eventId: 4625,
        account: 'USER01',
        srcIp: ip,
        workstation: 'PC01',
        reason: '密碼錯誤',
      }));

    // 1. 預設 adCorrelationEnabled=false: 即使傳入 adFailEvents 也不計入，且整體 dataComplete 維持 true
    const offRes = evaluateNasRules(baseInput({ authEvents: [nasShareAccess], adFailEvents: mkAdFails(WORK_T) }));
    assert.equal(offRes.findings.filter((f) => f.rule === 'NA-1').length, 0);
    assert.equal(offRes.dataComplete, true);

    // 2. 開啟 adCorrelationEnabled=true 且落在 0x0004 的 ±skewMs(120 秒)內 → 計入觸發 NA-1
    const cfgOn = defaultNasConfig();
    cfgOn.adCorrelationEnabled = true;
    const withinRes = evaluateNasRules(baseInput({ config: cfgOn, authEvents: [nasShareAccess], adFailEvents: mkAdFails(WORK_T + 60_000 - 120_000) }));
    const na1 = withinRes.findings.find((f) => f.rule === 'NA-1');
    assert.ok(na1);
    assert.equal(na1.dataComplete, true);
    assert.deepEqual(na1.incompleteReasons, []);
    assert.equal(na1.notes, undefined);
    assert.deepEqual(withinRes.notes, []);
    assert.deepEqual(na1.evidenceSummary.sources, ['ad-nq17']);

    // 3. 同 IP 但時間差超過 ±skewMs（例如差 5 分鐘，仍在 1 小時內）→ 不計入
    const outsideRes = evaluateNasRules(baseInput({ config: cfgOn, authEvents: [nasShareAccess], adFailEvents: mkAdFails(WORK_T + 60_000 + 300_000) }));
    assert.equal(outsideRes.findings.filter((f) => f.rule === 'NA-1').length, 0);

    // 4. file5m 5 分鐘桶：[bucket - skew, bucket + 5m + skew] 內計入、超過不計入
    const f5m: NasRuleFile5mRow = {
      bucket: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\user01',
      srcIp: '192.0.2.21',
      share: 'SHARE01',
      action: 'rename',
      opCount: 3,
      uniqPaths: 3,
      uniqDirs: 1,
      extChanged: 0,
      topExtTo: [],
    };
    // bucket + 5m + 120s - 1000ms（全部 10 筆都在 bucket + 5m + skew 內）→ 計入
    const f5mIn = evaluateNasRules(baseInput({ config: cfgOn, file5m: [f5m], adFailEvents: mkAdFails(WORK_T + 5 * 60_000 + 119_000, '192.0.2.21') }));
    assert.equal(f5mIn.findings.filter((f) => f.rule === 'NA-1').length, 1);
    // bucket + 5m + 121s（超過 skew）→ 不計入
    const f5mOut = evaluateNasRules(baseInput({ config: cfgOn, file5m: [f5m], adFailEvents: mkAdFails(WORK_T + 5 * 60_000 + 121_000, '192.0.2.21') }));
    assert.equal(f5mOut.findings.filter((f) => f.rule === 'NA-1').length, 0);

    // 5. 開啟狀態下 AD 查詢失敗(adFailEvents = null)須明確標示不完整
    const incomplete = evaluateNasRules(baseInput({ config: cfgOn, authEvents: [nasShareAccess], adFailEvents: null }));
    assert.equal(incomplete.dataComplete, false);
    assert.ok(incomplete.incompleteReasons.some((r) => r.includes('SMB 失敗資料不完整')));
  });

  it('NA-2: 4 個帳號不觸發、5 個不同帳號觸發 critical', () => {
    const mk = (accounts: number): NasRuleAuthEvent[] =>
      Array.from({ length: accounts }, (_, i) => ({
        eventTime: WORK_T + i * 1000,
        host: 'TEST-NAS',
        action: 'login_fail',
        protocol: 'dsm',
        eventId: '0x0015',
        account: `user0${i}`,
        accountType: 'local',
        isAdmin: false,
        srcIp: '192.0.2.30',
        target: 'DSM',
        result: 'failure',
      }));
    assert.equal(evaluateNasRules(baseInput({ authEvents: mk(4) })).findings.filter((f) => f.rule === 'NA-2').length, 0);
    const hit = evaluateNasRules(baseInput({ authEvents: mk(5) })).findings.filter((f) => f.rule === 'NA-2');
    assert.equal(hit.length, 1);
    assert.equal(hit[0]!.severity, 'critical');
    assert.equal(hit[0]!.count, 5);
  });

  it('NA-3: 10 分鐘內失敗 4 次後成功不觸發、失敗 5 次後成功觸發 high', () => {
    const mk = (fails: number): NasRuleAuthEvent[] => [
      ...Array.from({ length: fails }, (_, i) => ({
        eventTime: WORK_T + i * 1000,
        host: 'TEST-NAS',
        action: 'login_fail',
        protocol: 'dsm',
        eventId: '0x0015',
        account: 'user02',
        accountType: 'local',
        isAdmin: false,
        srcIp: '192.0.2.15',
        target: 'DSM',
        result: 'failure',
      })),
      {
        eventTime: WORK_T + 120_000,
        host: 'TEST-NAS',
        action: 'login_ok',
        protocol: 'dsm',
        eventId: '0x0014',
        account: 'user02',
        accountType: 'local',
        isAdmin: false,
        srcIp: '192.0.2.15',
        target: 'DSM',
        result: 'success',
      },
    ];
    assert.equal(evaluateNasRules(baseInput({ authEvents: mk(4) })).findings.filter((f) => f.rule === 'NA-3').length, 0);
    const hit = evaluateNasRules(baseInput({ authEvents: mk(5) })).findings.filter((f) => f.rule === 'NA-3');
    assert.equal(hit.length, 1);
    assert.equal(hit[0]!.severity, 'high');
  });

  it('NA-6: 空管理員清單不判斷；填入管理員但未填 IT 網段不降級(high)；兩者皆填時上班 IT 網段降為 info、非上班仍 high', () => {
    const workLogin: NasRuleAuthEvent = {
      eventTime: WORK_T,
      host: 'TEST-NAS',
      action: 'login_ok',
      protocol: 'dsm',
      eventId: '0x0014',
      account: 'nas-admin',
      accountType: 'local',
      isAdmin: false,
      srcIp: '10.10.130.50',
      target: 'DSM',
      result: 'success',
    };
    // 1. 管理員清單空白 → 不觸發
    assert.equal(evaluateNasRules(baseInput({ authEvents: [workLogin] })).findings.filter((f) => f.rule === 'NA-6').length, 0);

    // 2. 填入管理員、IT 網段空白 → 不降級,維持 high
    const cfgAdminOnly = defaultNasConfig();
    cfgAdminOnly.adminAccounts = ['nas-admin'];
    const rAdminOnly = evaluateNasRules(baseInput({ config: cfgAdminOnly, authEvents: [workLogin] })).findings.filter((f) => f.rule === 'NA-6');
    assert.equal(rAdminOnly.length, 1);
    assert.equal(rAdminOnly[0]!.severity, 'high');

    // 3. 填入管理員 + IT 網段 → 上班時間 IT 網段降為 info
    const cfgBoth = defaultNasConfig();
    cfgBoth.adminAccounts = ['nas-admin'];
    cfgBoth.itAdminIps = ['10.10.130.0/24'];
    const rInfo = evaluateNasRules(baseInput({ config: cfgBoth, authEvents: [workLogin] })).findings.filter((f) => f.rule === 'NA-6');
    assert.equal(rInfo.length, 1);
    assert.equal(rInfo[0]!.severity, 'info');

    // 4. 非上班時間即使在 IT 網段仍為 high
    const offLogin = { ...workLogin, eventTime: OFF_T };
    const rOff = evaluateNasRules(baseInput({ config: cfgBoth, authEvents: [offLogin] })).findings.filter((f) => f.rule === 'NA-6');
    assert.equal(rOff.length, 1);
    assert.equal(rOff[0]!.severity, 'high');
  });

  it('NA-8: 內網 IP 不觸發，非內網公開 IP 觸發 medium', () => {
    const priv: NasRuleAuthEvent = {
      eventTime: WORK_T,
      host: 'TEST-NAS',
      action: 'login_ok',
      protocol: 'dsm',
      eventId: '0x0014',
      account: 'user03',
      accountType: 'local',
      isAdmin: false,
      srcIp: '10.10.112.20',
      target: 'DSM',
      result: 'success',
    };
    const ext = { ...priv, srcIp: '198.51.100.77' };
    assert.equal(evaluateNasRules(baseInput({ authEvents: [priv] })).findings.filter((f) => f.rule === 'NA-8').length, 0);
    const hit = evaluateNasRules(baseInput({ authEvents: [ext] })).findings.filter((f) => f.rule === 'NA-8');
    assert.equal(hit.length, 1);
    assert.equal(hit[0]!.severity, 'medium');
  });

  it('NF-1: 199 筆不觸發、200 筆觸發 high、改副檔名 ≥ 50% 升級 critical；服務帳號白名單生效前後對照', () => {
    const mkRow = (opCount: number, extChanged: number, topExtTo: string[] = []): NasRuleFile5mRow => ({
      bucket: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\svc-sync',
      srcIp: '10.10.112.30',
      share: 'SHARE01',
      action: 'rename',
      opCount,
      uniqPaths: opCount,
      uniqDirs: 3,
      extChanged,
      topExtTo,
    });
    assert.equal(evaluateNasRules(baseInput({ file5m: [mkRow(199, 0)] })).findings.filter((f) => f.rule === 'NF-1').length, 0);

    const high = evaluateNasRules(baseInput({ file5m: [mkRow(200, 10, ['txt'])] })).findings.filter((f) => f.rule === 'NF-1');
    assert.equal(high.length, 1);
    assert.equal(high[0]!.severity, 'high');

    const crit = evaluateNasRules(baseInput({ file5m: [mkRow(200, 150, ['locked'])] })).findings.filter((f) => f.rule === 'NF-1');
    assert.equal(crit.length, 1);
    assert.equal(crit[0]!.severity, 'critical');

    // 填入服務帳號白名單後不再觸發
    const cfg = defaultNasConfig();
    cfg.serviceAccounts = ['DEMO\\svc-sync'];
    assert.equal(evaluateNasRules(baseInput({ config: cfg, file5m: [mkRow(200, 150, ['locked'])] })).findings.filter((f) => f.rule === 'NF-1').length, 0);
  });

  it('NF-2: 499 筆不觸發、500 筆觸發 high；服務帳號白名單排除', () => {
    const mk = (opCount: number): NasRuleFile5mRow => ({
      bucket: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\svc-clean',
      srcIp: '10.10.112.31',
      share: 'SHARE01',
      action: 'delete',
      opCount,
      uniqPaths: opCount,
      uniqDirs: 5,
      extChanged: 0,
      topExtTo: [],
    });
    assert.equal(evaluateNasRules(baseInput({ file5m: [mk(499)] })).findings.filter((f) => f.rule === 'NF-2').length, 0);
    assert.equal(evaluateNasRules(baseInput({ file5m: [mk(500)] })).findings.filter((f) => f.rule === 'NF-2')[0]?.severity, 'high');
    const cfg = defaultNasConfig();
    cfg.serviceAccounts = ['DEMO\\svc-clean'];
    assert.equal(evaluateNasRules(baseInput({ config: cfg, file5m: [mk(500)] })).findings.filter((f) => f.rule === 'NF-2').length, 0);
  });

  it('NF-6: 非上班時段 299 不觸發、300 觸發 high；敏感資料夾(含 S2 移入敏感資料夾)升級 critical', () => {
    const mk = (bucket: number, opCount: number, share = 'PUBLIC'): NasRuleFile5mRow => ({
      bucket,
      host: 'TEST-NAS',
      account: 'DEMO\\user04',
      srcIp: '10.10.112.32',
      share,
      action: 'rename',
      opCount,
      uniqPaths: opCount,
      uniqDirs: 2,
      extChanged: 0,
      topExtTo: [],
    });
    // 上班時段不觸發 NF-6
    assert.equal(evaluateNasRules(baseInput({ file5m: [mk(WORK_T, 400)] })).findings.filter((f) => f.rule === 'NF-6').length, 0);
    // 非上班時段 299 不觸發、300 觸發 high
    assert.equal(evaluateNasRules(baseInput({ file5m: [mk(OFF_T, 299)] })).findings.filter((f) => f.rule === 'NF-6').length, 0);
    assert.equal(evaluateNasRules(baseInput({ file5m: [mk(OFF_T, 300)] })).findings.filter((f) => f.rule === 'NF-6')[0]?.severity, 'high');

    // 填入敏感資料夾且來源為一般資料夾但 sensitiveFileHours 含 S2 移入敏感資料夾 → 升級 critical
    const cfg = defaultNasConfig();
    cfg.sensitiveShares = ['Finance-Test'];
    const s2 = evaluateNasRules(
      baseInput({
        config: cfg,
        file5m: [mk(OFF_T, 300, 'PUBLIC')],
        sensitiveFileHours: [{ hour: Math.floor(OFF_T / 3600_000) * 3600_000, account: 'DEMO\\user04', shares: ['PUBLIC'] }],
      }),
    ).findings.filter((f) => f.rule === 'NF-6');
    assert.equal(s2.length, 1);
    assert.equal(s2[0]!.severity, 'critical');
  });

  it('NF-7 (B3): 預設停用不產生發現；開啟 fileLogSilentEnabled 後 25 分鐘不觸發、30 分鐘觸發 medium、維護中略過', () => {
    const mkHeat = (buckets: number): NasHeatRow[] =>
      Array.from({ length: buckets }, (_, i) => ({
        t: WORK_T + i * 5 * 60_000,
        totalEvents: 2,
        failLogins: 0,
        autoblocks: 0,
        adminLogins: 0,
        configChanges: 0,
        backupIssues: 0,
        fileTotal: 0,
        fileDelete: 0,
        fileRename: 0,
        fileWrite: 0,
        fileRead: 0,
      }));
    // 預設 fileLogSilentEnabled=false → 即使連續 30 分鐘無檔案日誌也不產生 NF-7
    const rDefault = evaluateNasRules(baseInput({ fromMs: WORK_T, toMs: WORK_T + 30 * 60_000, nowMs: WORK_T + 30 * 60_000, heat5m: mkHeat(6) }));
    assert.equal(rDefault.findings.filter((f) => f.rule === 'NF-7').length, 0);

    // 開啟後行為與原本一致
    const cfgOn = defaultNasConfig();
    cfgOn.fileLogSilentEnabled = true;
    const r25 = evaluateNasRules(baseInput({ config: cfgOn, fromMs: WORK_T, toMs: WORK_T + 25 * 60_000, nowMs: WORK_T + 25 * 60_000, heat5m: mkHeat(5) }));
    assert.equal(r25.findings.filter((f) => f.rule === 'NF-7').length, 0);

    const r30 = evaluateNasRules(baseInput({ config: cfgOn, fromMs: WORK_T, toMs: WORK_T + 30 * 60_000, nowMs: WORK_T + 30 * 60_000, heat5m: mkHeat(6) }));
    assert.equal(r30.findings.filter((f) => f.rule === 'NF-7')[0]?.severity, 'medium');

    const cfgMaint = defaultNasConfig();
    cfgMaint.fileLogSilentEnabled = true;
    cfgMaint.maintenanceUntil = new Date(WORK_T + 60 * 60_000).toISOString();
    const rMaint = evaluateNasRules(baseInput({ config: cfgMaint, fromMs: WORK_T, toMs: WORK_T + 30 * 60_000, nowMs: WORK_T + 30 * 60_000, heat5m: mkHeat(6) }));
    assert.equal(rMaint.findings.filter((f) => f.rule === 'NF-7').length, 0);
  });

  it('NC-2 與 NC-8 (N3): 僅處理已有樣本之 user_modify（忽略未有解析樣本之 user_add）；非上班時段同時產生 NC-8 升級為 high', () => {
    const evWork: NasRuleConfigEvent = {
      eventTime: WORK_T,
      host: 'TEST-NAS',
      action: 'user_modify',
      account: 'testadmin',
      srcIp: '',
      target: 'nas-test01',
      result: 'success',
    };
    const evUnparsedAdd: NasRuleConfigEvent = { ...evWork, action: 'user_add', target: 'nas-test02' };
    const rWork = evaluateNasRules(baseInput({ configEvents: [evWork, evUnparsedAdd] }));
    assert.equal(rWork.findings.filter((f) => f.rule === 'NC-2').length, 1);
    assert.equal(rWork.findings.filter((f) => f.rule === 'NC-2')[0]?.subject, 'nas-test01');
    assert.equal(rWork.findings.filter((f) => f.rule === 'NC-8').length, 0);

    const rOff = evaluateNasRules(baseInput({ configEvents: [{ ...evWork, eventTime: OFF_T }] }));
    assert.equal(rOff.findings.filter((f) => f.rule === 'NC-2').length, 1);
    const nc8 = rOff.findings.filter((f) => f.rule === 'NC-8');
    assert.equal(nc8.length, 1);
    assert.equal(nc8[0]!.severity, 'high');
  });

  it('NB-7: 靜默 14 分鐘不觸發、15 分鐘觸發 high；維護中開關有效時不觸發', () => {
    const nowMs = WORK_T + 20 * 60_000;
    const r14 = evaluateNasRules(baseInput({ nowMs, hostLastReceived: [{ host: 'TEST-NAS', lastReceivedAtMs: nowMs - 14 * 60_000 }] }));
    assert.equal(r14.findings.filter((f) => f.rule === 'NB-7').length, 0);

    const r15 = evaluateNasRules(baseInput({ nowMs, hostLastReceived: [{ host: 'TEST-NAS', lastReceivedAtMs: nowMs - 15 * 60_000 }] }));
    assert.equal(r15.findings.filter((f) => f.rule === 'NB-7')[0]?.severity, 'high');

    const cfgMaint = defaultNasConfig();
    cfgMaint.maintenanceUntil = new Date(nowMs + 30 * 60_000).toISOString();
    const rMaint = evaluateNasRules(baseInput({ config: cfgMaint, nowMs, hostLastReceived: [{ host: 'TEST-NAS', lastReceivedAtMs: nowMs - 30 * 60_000 }] }));
    assert.equal(rMaint.findings.filter((f) => f.rule === 'NB-7').length, 0);
  });

  it('B1: NF-3 僅計算 create（不計 write）且排除服務帳號；NF-4 偵測多資料夾勒索信檔名且證據摘要不含完整路徑', () => {
    const mkCreateRow = (action: string, opCount: number, uniqDirs: number, account = 'DEMO\\emp01'): NasRuleFile5mRow => ({
      bucket: WORK_T,
      host: 'TEST-NAS',
      account,
      srcIp: '192.0.2.10',
      share: 'Public-Test',
      action,
      opCount,
      uniqPaths: opCount,
      uniqDirs,
      extChanged: 0,
      topExtTo: [],
    });

    // write 1,500 筆不應觸發 NF-3
    const outWrite = evaluateNasRules(baseInput({ file5m: [mkCreateRow('write', 1500, 30)] }));
    assert.equal(outWrite.findings.filter((f) => f.rule === 'NF-3').length, 0);

    // create 1,000 筆跨 20 資料夾觸發 NF-3（medium）
    const outCreate = evaluateNasRules(baseInput({ file5m: [mkCreateRow('create', 1000, 20)] }));
    const nf3 = outCreate.findings.filter((f) => f.rule === 'NF-3');
    assert.equal(nf3.length, 1);
    assert.equal(nf3[0]!.severity, 'medium');
    assert.equal(nf3[0]!.title, '短時間跨多資料夾大量建立檔案');

    // 服務帳號白名單排除 NF-3
    const svcCfg = defaultNasConfig();
    svcCfg.serviceAccounts = ['DEMO\\svc-sync'];
    const outSvc = evaluateNasRules(baseInput({ config: svcCfg, file5m: [mkCreateRow('create', 1500, 30, 'DEMO\\svc-sync')] }));
    assert.equal(outSvc.findings.filter((f) => f.rule === 'NF-3').length, 0);

    // NF-4: 2 個資料夾不觸發，3 個不同資料夾建立疑似勒索信（不分大小寫）觸發 critical，證據摘要不含檔名與路徑
    assert.equal(matchWildcardIgnoreCase('HOW_TO_DECRYPT_FILES.txt', 'HOW_TO_*'), true);
    assert.equal(matchWildcardIgnoreCase('readme_now.TXT', '*README*.txt'), true);
    const mkOp = (dir: string, name: string): NasRuleCreateFileOp => ({
      eventTime: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\emp02',
      srcIp: '192.0.2.20',
      share: 'Finance-Test',
      path: `${dir}/${name}`,
      ext: 'txt',
    });
    const outNf4Low = evaluateNasRules(baseInput({ createFileOps: [mkOp('/d1', 'README_DECRYPT.txt'), mkOp('/d2', 'HOW_TO_RESTORE.html')] }));
    assert.equal(outNf4Low.findings.filter((f) => f.rule === 'NF-4').length, 0);

    const outNf4Hit = evaluateNasRules(
      baseInput({
        createFileOps: [
          mkOp('/secret-dir-1', 'README_NOW.txt'),
          mkOp('/secret-dir-2', 'how_to_recover.html'),
          mkOp('/secret-dir-3', 'FILES_RESTORE_GUIDE.txt'),
        ],
      }),
    );
    const nf4 = outNf4Hit.findings.filter((f) => f.rule === 'NF-4');
    assert.equal(nf4.length, 1);
    assert.equal(nf4[0]!.severity, 'critical');
    const serialized = JSON.stringify(nf4[0]!.evidenceSummary) + nf4[0]!.summary;
    assert.equal(serialized.includes('secret-dir-1'), false);
    assert.equal(serialized.includes('README_NOW.txt'), false);
  });

  it('B2: NF-8 涵蓋危險檔 1→medium / 20→high / 3 share→high、.url→high、lnk 19/20、雙副檔名、U+202E、白名單豁免與不豁免、xlsm 不提示、js 套件目錄豁免', () => {
    const mk = (filePath: string, opts: Partial<NasRuleCreateFileOp> = {}): NasRuleCreateFileOp => {
      const parts = filePath.split('.');
      const ext = parts.length >= 2 ? parts.at(-1)!.toLowerCase() : '';
      return {
        eventTime: WORK_T,
        host: 'TEST-NAS',
        account: 'DEMO\\emp10',
        srcIp: '192.0.2.30',
        share: 'Public-Test',
        path: filePath,
        ext,
        ...opts,
      };
    };

    // 1. 一般危險檔 1 個 → medium
    const r1 = evaluateNasRules(baseInput({ createFileOps: [mk('/tools/setup.exe')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(r1.length, 1);
    assert.equal(r1[0]!.severity, 'medium');
    assert.equal(JSON.stringify(r1[0]!.evidenceSummary).includes('setup.exe'), false);

    // 2. 一般危險檔 20 個 → high；跨 3 個共用資料夾 → high
    const r20 = evaluateNasRules(
      baseInput({ createFileOps: Array.from({ length: 20 }, (_, i) => mk(`/bin/t-${i}.exe`)) }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(r20.length, 1);
    assert.equal(r20[0]!.severity, 'high');

    const r3s = evaluateNasRules(
      baseInput({
        createFileOps: [
          mk('/a.ps1', { share: 'ShareA' }),
          mk('/b.bat', { share: 'ShareB' }),
          mk('/c.cmd', { share: 'ShareC' }),
        ],
      }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(r3s.length, 1);
    assert.equal(r3s[0]!.severity, 'high');

    // 3. .url 1 個 → high
    const rUrl = evaluateNasRules(baseInput({ createFileOps: [mk('/link/clickme.URL')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rUrl.length, 1);
    assert.equal(rUrl[0]!.severity, 'high');

    // 4. .lnk 19 個不提示、20 個 → medium
    const rLnk19 = evaluateNasRules(
      baseInput({ createFileOps: Array.from({ length: 19 }, (_, i) => mk(`/s/a-${i}.lnk`)) }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rLnk19.length, 0);
    const rLnk20 = evaluateNasRules(
      baseInput({ createFileOps: Array.from({ length: 20 }, (_, i) => mk(`/s/a-${i}.lnk`)) }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rLnk20.length, 1);
    assert.equal(rLnk20[0]!.severity, 'medium');

    // 5. 雙副檔名 報價單.pdf.exe → high 且標示「雙副檔名」
    const rDouble = evaluateNasRules(baseInput({ createFileOps: [mk('/sales/報價單.pdf.exe')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rDouble.length, 1);
    assert.equal(rDouble[0]!.severity, 'high');
    assert.ok((rDouble[0]!.evidenceSummary.reasons as string[]).includes('雙副檔名'));
    assert.equal(JSON.stringify(rDouble[0]!.evidenceSummary).includes('報價單'), false);

    // 6. 含 U+202E 方向控制字元 → high 且標示「方向控制字元」
    const rBidi = evaluateNasRules(baseInput({ createFileOps: [mk('/sales/invoice\u202efdp.exe')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rBidi.length, 1);
    assert.equal(rBidi[0]!.severity, 'high');
    assert.ok((rBidi[0]!.evidenceSummary.reasons as string[]).includes('方向控制字元'));
    assert.equal(inspectCreatedFilePath('/sales/invoice\u202eexe.pdf').hasBidiControl, true);

    // 7. 白名單共用資料夾：.exe 不提示，但 .scf 與雙副檔名仍 high
    const allowCfg = defaultNasConfig();
    allowCfg.dangerousAllowShares = ['IT-Installers'];
    const rAllowExe = evaluateNasRules(
      baseInput({ config: allowCfg, createFileOps: [mk('/pkgs/installer.exe', { share: 'IT-Installers' })] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rAllowExe.length, 0);

    const rAllowScf = evaluateNasRules(
      baseInput({ config: allowCfg, createFileOps: [mk('/pkgs/evil.scf', { share: 'IT-Installers' })] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rAllowScf.length, 1);
    assert.equal(rAllowScf[0]!.severity, 'high');

    const rAllowDouble = evaluateNasRules(
      baseInput({ config: allowCfg, createFileOps: [mk('/pkgs/報價單.pdf.exe', { share: 'IT-Installers' })] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rAllowDouble.length, 1);
    assert.equal(rAllowDouble[0]!.severity, 'high');

    // 8. 預設不列入 xlsm / docm / zip
    const rMacro = evaluateNasRules(
      baseInput({ createFileOps: [mk('/fin/budget.xlsm'), mk('/fin/report.docm'), mk('/fin/archive.zip')] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rMacro.length, 0);

    // 9. js 僅在套件目錄以外才算危險
    assert.equal(isPathInPackageDir('/app/node_modules/pkg/index.js', defaultNasConfig().packageDirMarkers), true);
    assert.equal(isPathInPackageDir('/app/my_venv/script.js', defaultNasConfig().packageDirMarkers), false);
    const rJsInPkg = evaluateNasRules(
      baseInput({ createFileOps: [mk('/proj/node_modules/lodash/index.js')] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rJsInPkg.length, 0);
    const rJsOutside = evaluateNasRules(
      baseInput({ createFileOps: [mk('/Finance/payload.js')] }),
    ).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(rJsOutside.length, 1);
    assert.equal(rJsOutside[0]!.severity, 'medium');
  });

  it('B3 + B4: NF-9 500→info / 5,000 或 3 share→medium / codeBurstEnabled=false 停用，與 B4 清單正規化/上限驗證', () => {
    const mkCode = (i: number, share = 'Dev-Share'): NasRuleCreateFileOp => ({
      eventTime: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\dev01',
      srcIp: '192.0.2.40',
      share,
      path: `/repo/node_modules/pkg/file-${i}.js`,
      ext: 'js',
    });

    // 499 筆不觸發
    assert.equal(
      evaluateNasRules(baseInput({ createFileOps: Array.from({ length: 499 }, (_, i) => mkCode(i)) })).findings.filter((f) => f.rule === 'NF-9').length,
      0,
    );

    // 500 筆 → info 且含「疑似安裝套件或複製專案到 NAS」
    const r500 = evaluateNasRules(
      baseInput({ createFileOps: Array.from({ length: 500 }, (_, i) => mkCode(i)) }),
    ).findings.filter((f) => f.rule === 'NF-9');
    assert.equal(r500.length, 1);
    assert.equal(r500[0]!.severity, 'info');
    assert.ok(r500[0]!.summary.includes('疑似安裝套件或複製專案到 NAS'));

    // 跨 3 個共用資料夾（≥ 500 筆）→ medium
    const r3Shares = evaluateNasRules(
      baseInput({
        createFileOps: Array.from({ length: 501 }, (_, i) => mkCode(i, i % 3 === 0 ? 'S1' : i % 3 === 1 ? 'S2' : 'S3')),
      }),
    ).findings.filter((f) => f.rule === 'NF-9');
    assert.equal(r3Shares.length, 1);
    assert.equal(r3Shares[0]!.severity, 'medium');

    // codeBurstEnabled=false → 不觸發 NF-9
    const offCfg = defaultNasConfig();
    offCfg.codeBurstEnabled = false;
    assert.equal(
      evaluateNasRules(baseInput({ config: offCfg, createFileOps: Array.from({ length: 600 }, (_, i) => mkCode(i)) })).findings.filter((f) => f.rule === 'NF-9').length,
      0,
    );

    // B4 驗證：副檔名轉小寫、去前導點、去重，每個清單最多 200 個
    const normRes = validateNasConfig({
      dangerousExtensions: ['.EXE', 'exe', '..Ps1', 'library-ms'],
      hashLeakExtensions: ['.URL', 'url'],
      countOnlyExtensions: ['.LNK'],
      dangerousAllowShares: ['/IT-Tools/', 'it-tools'],
      codeFileExtensions: ['.PY', 'js', '.JS'],
      packageDirMarkers: ['\\Node_Modules', 'venv/'],
      codeBurstEnabled: false,
      thresholds: { 'NF-8': 25, 'NF-8_SHARES': 4, 'NF-8_LNK': 30, 'NF-9': 600, 'NF-9_HIGH': 6000, 'NF-9_SHARES': 4 },
    });
    assert.equal(normRes.errors.length, 0);
    assert.deepEqual(normRes.config?.dangerousExtensions, ['exe', 'ps1', 'library-ms']);
    assert.deepEqual(normRes.config?.hashLeakExtensions, ['url']);
    assert.deepEqual(normRes.config?.countOnlyExtensions, ['lnk']);
    assert.deepEqual(normRes.config?.dangerousAllowShares, ['IT-Tools']);
    assert.deepEqual(normRes.config?.codeFileExtensions, ['py', 'js']);
    assert.deepEqual(normRes.config?.packageDirMarkers, ['node_modules/', 'venv/']);
    assert.equal(normRes.config?.codeBurstEnabled, false);

    // 超過 200 個項目應回驗證錯誤
    const tooMany = validateNasConfig({
      dangerousExtensions: Array.from({ length: 201 }, (_, i) => `ext${i}`),
      packageDirMarkers: ['../escape'],
      codeBurstEnabled: 'true',
    });
    assert.equal(tooMany.config, null);
    assert.ok(tooMany.errors.some((e) => e.field === 'dangerousExtensions'));
    assert.ok(tooMany.errors.some((e) => e.field === 'packageDirMarkers[0]'));
    assert.ok(tooMany.errors.some((e) => e.field === 'codeBurstEnabled'));
  });
});

describe('2026-12-17 Claude 修正:建立 log 大量資料、NF-9 嚴重度與檔名邊界', () => {
  const FIVE_MIN = 5 * 60_000;
  const FIFTEEN_MIN = 15 * 60_000;
  const busyRow = (bucket: number, account = 'DEMO\\busy01'): NasRuleFile5mRow => ({
    bucket,
    host: 'TEST-NAS',
    account,
    srcIp: '192.0.2.30',
    share: 'Dept-Test',
    action: 'create',
    opCount: 8000,
    uniqPaths: 8000,
    uniqDirs: 1000,
    extChanged: 0,
    topExtTo: [],
  });
  const dayInput = (file5m: NasRuleFile5mRow[]) =>
    baseInput({ fromMs: WORK_T - 12 * 3600_000, toMs: WORK_T + 12 * 3600_000, nowMs: WORK_T + 12 * 3600_000, file5m });

  it('NF-3:同帳號 24 小時每 5 分鐘 8,000 筆仍照常觸發(不加白名單、不調門檻),但只合併成 1 筆', () => {
    const rows = Array.from({ length: 288 }, (_, i) => busyRow(WORK_T - 12 * 3600_000 + i * FIVE_MIN));
    const nf3 = evaluateNasRules(dayInput(rows)).findings.filter((f) => f.rule === 'NF-3');
    assert.equal(nf3.length, 1);
    assert.equal(nf3[0]!.count, 288 * 8000);
    assert.equal((nf3[0]!.evidenceSummary as { windowsMerged: number }).windowsMerged, 288);
  });

  it('NF-3:量偶爾掉到門檻下(間隔 ≤ 30 分鐘)仍併成同一筆;間隔超過 30 分鐘才另起一筆', () => {
    // 每小時有 20 分鐘低於門檻 → 仍 1 筆
    const dips = Array.from({ length: 12 * 12 }, (_, i) => WORK_T - 6 * 3600_000 + i * FIVE_MIN)
      .filter((_, i) => i % 12 < 8)
      .map((b) => busyRow(b));
    assert.equal(evaluateNasRules(dayInput(dips)).findings.filter((f) => f.rule === 'NF-3').length, 1);

    // 中午停 1 小時 → 2 筆
    const morning = Array.from({ length: 24 }, (_, i) => busyRow(WORK_T + i * FIVE_MIN));
    const afternoon = Array.from({ length: 24 }, (_, i) => busyRow(WORK_T + 3 * 3600_000 + i * FIVE_MIN));
    assert.equal(evaluateNasRules(dayInput([...morning, ...afternoon])).findings.filter((f) => f.rule === 'NF-3').length, 2);

    // 不同帳號各自一筆
    const two = [busyRow(WORK_T), busyRow(WORK_T, 'DEMO\\busy02')];
    assert.equal(evaluateNasRules(dayInput(two)).findings.filter((f) => f.rule === 'NF-3').length, 2);
  });

  const codeBucket = (bucket: number, count: number, share = 'Dev-Test', ext = 'py'): NasRuleCreateCodeBucket => ({
    bucket,
    account: 'DEMO\\dev01',
    host: 'TEST-NAS',
    ext,
    share,
    ips: ['192.0.2.40'],
    count,
    minT: bucket,
    maxT: bucket + 60_000,
  });

  it('NF-9:嚴重度依單一 15 分鐘窗判斷,連續 11 窗各 500 筆合計 5,500 仍是 info;單窗 5,000 才 medium', () => {
    const steady = Array.from({ length: 11 }, (_, i) => codeBucket(WORK_T + i * FIFTEEN_MIN, 500));
    const s1 = evaluateNasRules(baseInput({ createCodeBuckets: steady })).findings.filter((f) => f.rule === 'NF-9');
    assert.equal(s1.length, 1);
    assert.equal(s1[0]!.count, 5500);
    assert.equal(s1[0]!.severity, 'info');

    const peak = [codeBucket(WORK_T, 500), codeBucket(WORK_T + FIFTEEN_MIN, 5000)];
    const s2 = evaluateNasRules(baseInput({ createCodeBuckets: peak })).findings.filter((f) => f.rule === 'NF-9');
    assert.equal(s2[0]!.severity, 'medium');
    assert.equal((s2[0]!.evidenceSummary as { peakPerWindow: number }).peakPerWindow, 5000);

    // 兩個窗各碰 2 個共用資料夾、合計 3 個 → 仍 info;同一窗 3 個 → medium
    const spread = [
      codeBucket(WORK_T, 300, 'S1'),
      codeBucket(WORK_T, 300, 'S2'),
      codeBucket(WORK_T + FIFTEEN_MIN, 300, 'S2'),
      codeBucket(WORK_T + FIFTEEN_MIN, 300, 'S3'),
    ];
    assert.equal(evaluateNasRules(baseInput({ createCodeBuckets: spread })).findings.find((f) => f.rule === 'NF-9')?.severity, 'info');
    const oneWindow = [codeBucket(WORK_T, 200, 'S1'), codeBucket(WORK_T, 200, 'S2'), codeBucket(WORK_T, 200, 'S3')];
    assert.equal(evaluateNasRules(baseInput({ createCodeBuckets: oneWindow })).findings.find((f) => f.rule === 'NF-9')?.severity, 'medium');

    // codeBurstEnabled=false 時彙總輸入也不產生
    const off = defaultNasConfig();
    off.codeBurstEnabled = false;
    assert.equal(evaluateNasRules(baseInput({ config: off, createCodeBuckets: steady })).findings.filter((f) => f.rule === 'NF-9').length, 0);
  });

  it('NF-9:SQL 彙總輸入與明細自行彙總(aggregateCodeCreateOps)結果一致', () => {
    const ops: NasRuleCreateFileOp[] = Array.from({ length: 600 }, (_, i) => ({
      eventTime: WORK_T + i * 1000,
      host: 'TEST-NAS',
      account: 'DEMO\\dev01',
      srcIp: '192.0.2.40',
      share: i % 2 ? 'Dev-A' : 'Dev-B',
      path: i % 3 ? `proj/src/m${i}.py` : `proj/node_modules/pkg/f${i}.d`,
      ext: i % 3 ? 'py' : 'd',
    }));
    const buckets = aggregateCodeCreateOps(ops, defaultNasConfig());
    assert.equal(buckets.reduce((sum, b) => sum + b.count, 0), 600);
    const viaOps = evaluateNasRules(baseInput({ createFileOps: ops })).findings.filter((f) => f.rule === 'NF-9');
    const viaBuckets = evaluateNasRules(baseInput({ createCodeBuckets: buckets })).findings.filter((f) => f.rule === 'NF-9');
    assert.equal(viaOps.length, 1);
    assert.deepEqual(
      viaBuckets.map((f) => [f.count, f.severity, f.firstAt, f.lastAt]),
      viaOps.map((f) => [f.count, f.severity, f.firstAt, f.lastAt]),
    );
  });

  it('檔名邊界:倒數第二段有空白、隱藏檔開頭的雙副檔名都判斷;非副檔名格式的文字不進摘要', () => {
    assert.equal(inspectCreatedFilePath('a/invoice.pdf .exe').penultimateExt, 'pdf');
    assert.equal(inspectCreatedFilePath('a/.hidden.pdf.exe').penultimateExt, 'pdf');
    const odd = inspectCreatedFilePath('a/x\u202E.機密專案名稱-某人薪資', '機密專案名稱-某人薪資');
    assert.equal(odd.hasBidiControl, true);
    assert.equal(odd.finalExt, '');

    const mk = (p: string, share = 'Sales-Test'): NasRuleCreateFileOp => ({
      eventTime: WORK_T,
      host: 'TEST-NAS',
      account: 'DEMO\\emp09',
      srcIp: '192.0.2.50',
      share,
      path: p,
      ext: '',
    });
    const spaced = evaluateNasRules(baseInput({ createFileOps: [mk('q/invoice.pdf .exe')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(spaced[0]?.severity, 'high');
    assert.ok((spaced[0]!.evidenceSummary as { reasons: string[] }).reasons.includes('雙副檔名'));

    const leak = evaluateNasRules(baseInput({ createFileOps: [mk('q/x\u202E.機密專案名稱-某人薪資')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(leak[0]?.severity, 'high');
    assert.equal(JSON.stringify(leak[0]).includes('機密專案'), false, '摘要與證據摘要不可帶出檔名片段');

    // 套件目錄內的 x.png.js 不是偽裝檔(js 在套件目錄內不算危險,雙副檔名判斷一致)
    const pkg = evaluateNasRules(baseInput({ createFileOps: [mk('proj/node_modules/icons/logo.png.js')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(pkg.length, 0);
    // 套件目錄外仍是雙副檔名 high
    const outPkg = evaluateNasRules(baseInput({ createFileOps: [mk('share/logo.png.js')] })).findings.filter((f) => f.rule === 'NF-8');
    assert.equal(outPkg[0]?.severity, 'high');
  });
});
