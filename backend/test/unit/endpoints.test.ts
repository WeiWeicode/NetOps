/**
 * SI-1 ~ SI-3 端點電腦與 Windows 更新合規(docs/SMARTIT-PLAN.md):只用假資料,不連真實 SmartIT
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SmartItDbError } from '../../src/infra/mssql/smartit.js';
import type { SmartItComputerRow, SmartItEndpointSource, SmartItEndpointSnapshot } from '../../src/infra/mssql/smartit-endpoints.js';
import {
  compareAgentVersion,
  evaluateAntivirus,
  evaluateHardwareHealth,
  findLatestAgentVersion,
  isInZone,
  isPolicyUnassigned,
  isZoneConfigured,
  parseAgentVersion,
  validateNamePatterns,
} from '../../src/modules/endpoints/health.js';
import { loadEndpointsConfig } from '../../src/config.js';
import { classifyOs, parseBuild } from '../../src/modules/endpoints/lifecycle.js';
import { categorize, evaluate, normalizeFailedTitle, toDay, toTaipeiIso } from '../../src/modules/endpoints/winupdate.js';
import { createTestApp, type TestApp } from '../helpers.js';

const TODAY = '2026-12-08';
const NOW = Date.parse('2026-12-08T10:00:00+08:00');

describe('SI-2 生命週期判斷', () => {
  it('Windows 10 / 11 依版本與版別取支援期限', () => {
    assert.equal(classifyOs('Windows 10 Pro', '22H2', '19045.6456').supportEnd, '2025-10-14');
    assert.equal(classifyOs('Windows 10 Pro', '22H2', '19045.6456').esuEnd, '2028-10-10');
    assert.equal(classifyOs('Windows 10 Pro', '21H1', '19043.1526').supportEnd, '2022-12-13');
    assert.equal(classifyOs('Windows 10 Enterprise', '21H2', '19044.1').supportEnd, '2024-06-11');
    assert.equal(classifyOs('Windows 11 Pro', '25H2', '26200.9974').supportEnd, '2027-10-12');
    assert.equal(classifyOs('Windows 11 Enterprise', '24H2', '26100.1').supportEnd, '2027-10-12');
    const w26 = classifyOs('Windows 11 Pro', '26H2', '26300.9974');
    assert.equal(w26.estimated, true);
    assert.equal(w26.revision, 9974);
  });

  it('沒有 display version 時用組建主號;LTSC、Server、Windows 7', () => {
    assert.equal(classifyOs('Windows 10 Pro', '', '18363.1').version, '1909');
    assert.equal(classifyOs('Windows 11 Pro', null, '22631.4').version, '23H2');
    assert.equal(classifyOs('Windows 10 Enterprise LTSC 2019', '1809', '17763.1').supportEnd, '2029-01-09');
    assert.equal(classifyOs('Windows Server 2012 R2 Standard', '', '9600.21620').supportEnd, '2023-10-10');
    assert.equal(classifyOs('Windows Server 2019 Standard', '1809', '17763.107').supportEnd, '2029-01-09');
    assert.equal(classifyOs('Windows 7 Professional', '', '7601').supportEnd, '2020-01-14');
    assert.equal(classifyOs('', '', '').family, 'unknown');
    assert.deepEqual(parseBuild('19045.6456'), { build: 19045, revision: 6456 });
    assert.deepEqual(parseBuild('7601'), { build: 7601, revision: null });
  });
});

describe('SI-2 更新分類與狀態', () => {
  it('依 SmartIT type 與標題分類', () => {
    assert.equal(categorize(0, 'Windows 10 功能更新，版本 22H2'), 'os-feature');
    assert.equal(categorize(1, '2025-11 適用於 x64 系統 Windows 10 Version 22H2 的累積更新 (KB5071959)'), 'os-quality');
    assert.equal(categorize(1, '2026-11 安全性修補程式 (KB5132061) (26200.9974)'), 'os-quality');
    assert.equal(categorize(1, '2022-05 適用於 x64 系統 Windows 10 Version 20H2 的 .NET Framework 3.5 和 4.8 累積更新 (KB5013624)'), 'dotnet');
    assert.equal(categorize(1, 'Microsoft Office 2016 (KB5002620) 64 位元版本 的安全性更新'), 'office');
    assert.equal(categorize(2, '9NBLGGH3FRZM-Microsoft.VCLibs.140.00'), 'store');
    assert.equal(categorize(3, '安全情報更新 Microsoft Defender Antivirus - KB2267602'), 'defender');
    assert.equal(categorize(4, 'KB890830：Windows 惡意軟體移除工具 x64 - v5.147'), 'msrt');
    assert.equal(toDay('2026/11/25 00:11:12'), '2026-11-25');
    assert.equal(toDay('20261125'), '2026-11-25');
    assert.equal(toDay('bad'), null);
  });

  const w11 = { os: 'Windows 11 Pro', displayVersion: '25H2', build: '26200.9974' };

  it('正常 / 落後:最後 OS 更新取 hotfix 與安裝紀錄較新者,不算 .NET、Office', () => {
    const ok = evaluate(w11, { lastHotfixDay: '20260901', logs: [{ type: 1, result: 'Succeeded', title: '2026-11 安全性修補程式 (KB5132061) (26200.9974)', installDate: '2026/11/20 01:00:00' }] }, TODAY);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.lastOsUpdate, '2026-11-20');
    assert.equal(ok.daysSinceUpdate, 18);
    const behind = evaluate(w11, { lastHotfixDay: '20260901', logs: [{ type: 1, result: 'Succeeded', title: '2026-11 .NET 8.0.34 Security Update for x64 Client (KB5135243)', installDate: '2026/11/20 01:00:00' }] }, TODAY);
    assert.equal(behind.status, 'behind');
    assert.equal(behind.lastOsUpdate, '2026-09-01');
    assert.equal(evaluate(w11, { lastHotfixDay: null, logs: [] }, TODAY).status, 'behind', '沒有任何紀錄算落後');
  });

  it('停止支援、即將到期、可能已購 ESU、無法判斷', () => {
    const win10 = { os: 'Windows 10 Pro', displayVersion: '22H2', build: '19045.6456' };
    const eol = evaluate(win10, { lastHotfixDay: '20251111', logs: [] }, TODAY);
    assert.equal(eol.status, 'eol');
    assert.equal(eol.esuLikely, false);
    const esu = evaluate(win10, { lastHotfixDay: '20261118', logs: [] }, TODAY);
    assert.equal(esu.status, 'eol');
    assert.equal(esu.esuLikely, true);
    const exp = evaluate({ os: 'Windows Server 2016 Standard', displayVersion: '', build: '14393.1' }, { lastHotfixDay: '20261201', logs: [] }, TODAY);
    assert.equal(exp.status, 'expiring');
    assert.equal(exp.daysToEnd, 35);
    assert.equal(evaluate({ os: 'Linux', displayVersion: '', build: '' }, { lastHotfixDay: null, logs: [] }, TODAY).status, 'unknown');
  });

  it('近期失敗:後來同一個更新成功就不算;超過 30 天的不算', () => {
    const t = '2026-11 安全性修補程式 (KB5132061) (26200.9974)';
    const ev = evaluate(
      w11,
      {
        lastHotfixDay: '20261201',
        logs: [
          { type: 1, result: 'Failed', title: t, installDate: '2026/11/20 01:00:00' },
          { type: 1, result: 'Succeeded', title: t, installDate: '2026/11/21 01:00:00' },
          { type: 1, result: 'Failed', title: '2026-10 安全性修補程式 (KB1) (26200.1)', installDate: '2026/11/30 01:00:00' },
          { type: 1, result: 'Failed', title: '2026-09 安全性修補程式 (KB2) (26200.1)', installDate: '2026/10/01 01:00:00' },
          { type: 2, result: 'Failed', title: 'store app', installDate: '2026/12/01 01:00:00' },
        ],
      },
      TODAY,
    );
    assert.equal(ev.osFailed, 1);
    assert.deepEqual(ev.failedTitles, ['2026-10 安全性修補程式 (KB1) (26200.1)']);
    assert.deepEqual(ev.failedByCategory, { 'os-quality': 1, store: 1 });
  });
});

const computer = (over: Partial<SmartItComputerRow>): SmartItComputerRow => ({
  serial: 'id-1',
  computerName: 'PC-01',
  userId: 'S112009',
  lastUserId: 'S112009',
  ip: '10.1.1.1',
  mac: null,
  domain: 'gsmc.com.tw',
  os: 'Windows 11 Pro',
  osDisplayVersion: '25H2',
  osBuild: '26200.9974',
  cpu: 'Intel',
  cpuCores: 4,
  memoryMb: 16000,
  diskMb: 500000,
  diskFreeMb: 200000,
  manufacturer: 'ASUS',
  model: 'B1403',
  serialNumber: 'SN1',
  lastBoot: '20261207083438000',
  auditDate: '20261201120000',
  firstSeen: '20241118092916',
  agentVersion: '10.1',
  policyName: 'default',
  agentOnline: 'Y',
  agentLastCheck: '20261208081532',
  ...over,
});

describe('SI-1 / SI-3 端點 API', () => {
  let t: TestApp;
  let fail: Error | null = null;
  let calls = 0;
  const snapshot: SmartItEndpointSnapshot = {
    computers: [
      computer({}),
      computer({ serial: 'id-2', computerName: 'PC-02', userId: 'shared', os: 'Windows 10 Pro', osDisplayVersion: '22H2', osBuild: '19045.6456', agentLastCheck: '20261001000000' }),
      computer({ serial: 'id-3', computerName: 'PC-03', userId: 'S000001', osBuild: '26200.8875' }),
    ],
    lastHotfix: new Map([
      ['id-1', '20261120'],
      ['id-2', '20251111'],
      ['id-3', '20260801'],
    ]),
    logs: [{ serial: 'id-3', type: 1, result: 'Failed', title: '2026-11 安全性修補程式 (KB5132061) (26200.9974)', installDate: '2026/12/01 01:00:00' }],
    people: [{ employeeId: 'S112009', name: '測試人', deptCode: 'D1', deptName: '資訊部' }],
  };
  const source: SmartItEndpointSource = {
    async snapshot() {
      calls++;
      if (fail) throw fail;
      return snapshot;
    },
    async detail(serial) {
      return { disks: [{ drive: 'C:\\', type: 'Fixed', fileSystem: 'NTFS', totalMb: 100, freeMb: 10, system: true }], hotfixes: [{ product: 'Microsoft Windows', hotfix: 'Update(KB1)', installOn: '20261120' }], logs: serial === 'id-3' ? snapshot.logs : [] };
    },
  };
  before(async () => {
    t = await createTestApp({ endpoints: { source, now: () => NOW, cooldownMs: 0 } });
  });
  after(async () => t.close());

  it('OpenAPI:讀取 netops.endpoint.read、標記 netops.endpoint-mark.write、稽核 netops.endpoint-audit.read、AI 建議 netops.ai.use,都有 x-gherkin', async () => {
    const doc = (await t.app.inject('/openapi.json')).json();
    const ops = Object.entries(doc.paths as Record<string, Record<string, Record<string, unknown>>>)
      .filter(([p]) => p.startsWith('/v1/endpoint'))
      .flatMap(([p, m]) => Object.entries(m).map(([verb, op]) => ({ p, verb, op })));
    assert.equal(ops.length, 19);
    for (const { p, verb, op } of ops) {
      const expected = p.startsWith('/v1/endpoint-marks')
        ? 'netops.endpoint-mark.write'
        : p.startsWith('/v1/endpoint-audit')
          ? 'netops.endpoint-audit.read'
          : p === '/v1/endpoint-advice' && verb === 'post'
            ? 'netops.ai.use'
            : 'netops.endpoint.read';
      assert.equal(op['x-permission'], expected, `${verb} ${p}`);
      assert.ok(op['x-gherkin'], `${verb} ${p}`);
    }
  });

  it('摘要:狀態互斥、OS 分布、組建較舊、失敗排行;Agent 逾期', async () => {
    const r = await t.call({ url: '/v1/endpoint-winupdate-summary' });
    assert.equal(r.statusCode, 200, r.body);
    const s = r.json();
    assert.equal(s.total, 3);
    assert.deepEqual(s.byStatus, { eol: 1, expiring: 0, behind: 1, ok: 1, unknown: 0 });
    assert.equal(s.agentStale, 1);
    assert.equal(s.osFailedPcs, 1);
    assert.equal(s.unmarkedAttention, 2);
    const w11 = s.osRows.find((x: { version: string }) => x.version === '25H2');
    assert.equal(w11.latestBuild, '26200.9974');
    assert.equal(w11.olderBuild, 1);
    assert.equal(s.topFailed[0].pcs, 1);
  });

  it('清單:篩選、姓名部門(NaNa)、分頁', async () => {
    const all = (await t.call({ url: '/v1/endpoints' })).json();
    assert.equal(all.total, 3);
    assert.equal(all.items[0].status, 'eol', '預設最需處理的在前');
    const me = all.items.find((i: { id: string }) => i.id === 'id-1');
    assert.equal(me.user.name, '測試人');
    assert.equal(me.user.department, '資訊部');
    assert.equal((await t.call({ url: '/v1/endpoints?status=behind' })).json().items[0].id, 'id-3');
    assert.equal((await t.call({ url: '/v1/endpoints?flag=agent-stale' })).json().total, 1);
    assert.equal((await t.call({ url: '/v1/endpoints?q=pc-03' })).json().total, 1);
    const pg = (await t.call({ url: '/v1/endpoints?page=2&pageSize=2' })).json();
    assert.equal(pg.items.length, 1);
    assert.equal((await t.call({ url: '/v1/endpoints?pageSize=101' })).statusCode, 400);
  });

  it('標記:設定 → 清單與摘要即時反映 → 歷史 → 取消冪等', async () => {
    const put = await t.call({ method: 'PUT', url: '/v1/endpoint-marks/id-2', payload: { kind: 'replace', note: '明年汰換', until: '2027-06-30' } });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().by, 'S112009 測試S112009');
    const item = (await t.call({ url: '/v1/endpoints?mark=marked' })).json().items;
    assert.deepEqual(item.map((i: { id: string }) => i.id), ['id-2']);
    assert.equal(item[0].mark.kind, 'replace');
    assert.equal(item[0].mark.expired, false);
    const s = (await t.call({ url: '/v1/endpoint-winupdate-summary' })).json();
    assert.equal(s.marked.replace, 1);
    assert.equal(s.unmarkedAttention, 1);
    assert.equal((await t.call({ method: 'PUT', url: '/v1/endpoint-marks/id-2', payload: { kind: 'bad' } })).statusCode, 400);
    assert.equal((await t.call({ method: 'PUT', url: '/v1/endpoint-marks/nope', payload: { kind: 'done' } })).json().code, 'NETOPS_ENDPOINT_NOT_FOUND');
    assert.equal((await t.call({ method: 'DELETE', url: '/v1/endpoint-marks/id-2' })).statusCode, 204);
    assert.equal((await t.call({ method: 'DELETE', url: '/v1/endpoint-marks/id-2' })).statusCode, 204);
    const h = (await t.call({ url: '/v1/endpoint-mark-history' })).json().items;
    assert.deepEqual(h.map((x: { action: string }) => x.action), ['clear', 'set']);
    const d = (await t.call({ url: '/v1/endpoints/id-2' })).json();
    assert.equal(d.mark, null);
    assert.equal(d.history.length, 2);
    assert.equal(d.disks[0].drive, 'C:\\');
  });

  it('匯出 CSV 含 BOM 與欄位名稱', async () => {
    const r = await t.call({ url: '/v1/endpoints/export?status=eol' });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/csv/);
    const lines = r.body.replace(/^\uFEFF/, '').trim().split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? '', /^電腦名稱,IP/);
    assert.match(lines[1] ?? '', /^PC-02,/);
  });

  it('重新整理重讀 SmartIT;連不上回 424(不回 5xx)', async () => {
    const before = calls;
    assert.equal((await t.call({ method: 'POST', url: '/v1/endpoint-refreshes' })).statusCode, 200);
    assert.equal(calls, before + 1);
    fail = new SmartItDbError('timeout', 'SmartIT 資料庫連線或查詢逾時');
    const r = await t.call({ method: 'POST', url: '/v1/endpoint-refreshes' });
    assert.equal(r.statusCode, 424);
    assert.equal(r.json().code, 'NETOPS_SMARTIT_UNAVAILABLE');
    fail = null;
  });

  it('失敗排行點進來(failed=完整標題)、需處理未標記(flag=attention)、過期標記視同未標記', async () => {
    const title = '2026-11 安全性修補程式 (KB5132061) (26200.9974)';
    const f = (await t.call({ url: `/v1/endpoints?failed=${encodeURIComponent(title)}` })).json();
    assert.deepEqual(f.items.map((i: { id: string }) => i.id), ['id-3']);
    assert.equal((await t.call({ url: '/v1/endpoints?failed=no-such-update' })).json().total, 0);
    assert.deepEqual((await t.call({ url: '/v1/endpoints?flag=attention' })).json().items.map((i: { id: string }) => i.id).sort(), ['id-2', 'id-3']);
    // 有效日期不能早於今天、不能是不存在的日期
    assert.equal((await t.call({ method: 'PUT', url: '/v1/endpoint-marks/id-3', payload: { kind: 'tracking', until: '2026-12-01' } })).statusCode, 400);
    assert.equal((await t.call({ method: 'PUT', url: '/v1/endpoint-marks/id-3', payload: { kind: 'tracking', until: '2027-02-31' } })).statusCode, 400);
    assert.equal((await t.call({ method: 'PUT', url: '/v1/endpoint-marks/id-3', payload: { kind: 'tracking', until: TODAY } })).statusCode, 200);
    assert.deepEqual((await t.call({ url: '/v1/endpoints?flag=attention' })).json().items.map((i: { id: string }) => i.id), ['id-2']);
    // 把 until 改成過去(模擬時間經過):過期標記重新算入未標記與需處理
    const file = t.app.store.endpoints.readMarks<{ id: string; until: string | null }>();
    t.app.store.endpoints.saveMarks({ version: file.version + 1, marks: file.marks.map((m) => ({ ...m, until: '2026-12-01' })) });
    const um = (await t.call({ url: '/v1/endpoints?mark=unmarked' })).json();
    assert.ok(um.items.some((i: { id: string; mark: { expired: boolean } | null }) => i.id === 'id-3' && i.mark?.expired));
    assert.equal((await t.call({ url: '/v1/endpoint-winupdate-summary' })).json().unmarkedAttention, 2);
    assert.equal((await t.call({ method: 'DELETE', url: '/v1/endpoint-marks/id-3' })).statusCode, 204);
  });

  it('未來日期的 hotfix 不算最後更新(電腦時鐘錯誤)', () => {
    const ev = evaluate({ os: 'Windows 11 Pro', displayVersion: '25H2', build: '26200.1' }, { lastHotfixDay: '20270101', logs: [] }, TODAY);
    assert.equal(ev.lastOsUpdate, null);
    assert.equal(ev.status, 'behind');
    assert.equal(toDay('2026/02/31'), null);
  });

  it('重新整理冷卻 429;讀取失敗時沿用舊快照並帶 lastError,失敗不算冷卻', async () => {
    let ms = NOW;
    let broken = false;
    let reads = 0;
    const src: SmartItEndpointSource = {
      async snapshot() {
        reads++;
        if (broken) throw new Error('boom');
        return snapshot;
      },
      async detail() {
        throw new Error('boom');
      },
    };
    const t3 = await createTestApp({ endpoints: { source: src, now: () => ms, cooldownMs: 60_000, cacheMs: 60_000, warm: false } });
    try {
      assert.equal((await t3.call({ url: '/v1/endpoints' })).json().total, 3);
      const tooSoon = await t3.call({ method: 'POST', url: '/v1/endpoint-refreshes' });
      assert.equal(tooSoon.statusCode, 429);
      assert.equal(tooSoon.json().code, 'NETOPS_ENDPOINT_TOO_SOON');
      // 快取過期 + SmartIT 壞掉:清單沿用舊資料,lastError 有值(非 SmartItDbError 也不回 5xx)
      broken = true;
      ms += 120_000;
      const stale = (await t3.call({ url: '/v1/endpoints' })).json();
      assert.equal(stale.total, 3);
      assert.equal(stale.lastError.code, 'NETOPS_SMARTIT_UNAVAILABLE');
      // 15 秒內不重連
      const before = reads;
      await t3.call({ url: '/v1/endpoint-winupdate-summary' });
      assert.equal(reads, before);
      // 明細查詢失敗 → 424
      assert.equal((await t3.call({ url: '/v1/endpoints/id-1' })).statusCode, 424);
      // 失敗不算冷卻:可以馬上再按重新整理(仍失敗 → 424,不是 429)
      assert.equal((await t3.call({ method: 'POST', url: '/v1/endpoint-refreshes' })).statusCode, 424);
      broken = false;
      assert.equal((await t3.call({ method: 'POST', url: '/v1/endpoint-refreshes' })).statusCode, 200);
      assert.equal((await t3.call({ url: '/v1/endpoints' })).json().lastError, null);
    } finally {
      await t3.close();
    }
  });

  it('沒有設定 SmartIT 時回 503', async () => {
    const t2 = await createTestApp({ endpoints: { source: null } });
    try {
      const r = await t2.call({ url: '/v1/endpoints' });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().code, 'NETOPS_SMARTIT_DISABLED');
    } finally {
      await t2.close();
    }
  });

  it('SI-5 F2 / F3 / F5 / F6 與方案 B(incidentId 驗證、舊資料相容)', async () => {
    // F2: Defender 定義檔去掉版本號分組
    assert.equal(
      normalizeFailedTitle('安全情報更新 Microsoft Defender Antivirus - KB2267602 (版本 1.463.531.0)', 'defender'),
      '安全情報更新 Microsoft Defender Antivirus - KB2267602',
    );
    assert.equal(
      normalizeFailedTitle('Security Intelligence Update for Microsoft Defender Antivirus - KB2267602 (Version 1.463.642.0)', 'defender'),
      'Security Intelligence Update for Microsoft Defender Antivirus - KB2267602',
    );
    assert.equal(normalizeFailedTitle('2026-11 安全性修補程式 (KB5132061)', 'os-quality'), '2026-11 安全性修補程式 (KB5132061)');

    // F6: 標記時間轉 +08:00(精確到秒)
    assert.equal(toTaipeiIso('2026-12-08T01:14:37.927Z'), '2026-12-08T09:14:37+08:00');
    assert.equal(toTaipeiIso(null), null);

    // 建立含多版本 Defender 失敗、不同 OS 產品 / 版本的測試服務
    const snap2: SmartItEndpointSnapshot = {
      computers: [
        computer({ serial: 's-1', computerName: 'W11-PRO-25H2', os: 'Windows 11 Pro', osDisplayVersion: '25H2', osBuild: '26200.9974' }),
        computer({ serial: 's-2', computerName: 'W11-ENT-25H2', os: 'Windows 11 Enterprise', osDisplayVersion: '25H2', osBuild: '26200.9974' }),
        computer({ serial: 's-3', computerName: 'W11-PRO-24H2', os: 'Windows 11 Pro', osDisplayVersion: '24H2', osBuild: '26100.1' }),
        computer({ serial: 's-4', computerName: 'SRV-2016', os: 'Windows Server 2016 Standard', osDisplayVersion: '', osBuild: '14393.1' }),
      ],
      lastHotfix: new Map([
        ['s-1', '20261125'],
        ['s-2', '20261125'],
        ['s-3', '20261125'],
        ['s-4', '20261125'],
      ]),
      logs: [
        { serial: 's-1', type: 3, result: 'Failed', title: '安全情報更新 Microsoft Defender Antivirus - KB2267602 (版本 1.463.531.0)', installDate: '2026/12/05 01:00:00' },
        { serial: 's-2', type: 3, result: 'Failed', title: '安全情報更新 Microsoft Defender Antivirus - KB2267602 (版本 1.463.642.0)', installDate: '2026/12/06 01:00:00' },
      ],
      people: [],
    };
    const src2: SmartItEndpointSource = {
      async snapshot() {
        return snap2;
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };
    const ts = Date.parse('2026-12-08T01:14:37.927Z');
    const t4 = await createTestApp({ endpoints: { source: src2, now: () => ts, cooldownMs: 0 } });
    try {
      // F2: 兩台不同版本的 Defender 合併為 1 列(pcs = 2),且不影響 osFailedPcs(= 0)
      const sum = (await t4.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.equal(sum.osFailedPcs, 0);
      assert.equal(sum.topFailed.length, 1);
      assert.equal(sum.topFailed[0].title, '安全情報更新 Microsoft Defender Antivirus - KB2267602');
      assert.equal(sum.topFailed[0].pcs, 2);
      const byDef = (await t4.call({ url: `/v1/endpoints?failed=${encodeURIComponent(sum.topFailed[0].title)}` })).json();
      assert.equal(byDef.total, 2);

      // F3: 依 product + version 精準篩選該版本,以及無版本號 __none__
      const pro25 = (await t4.call({ url: '/v1/endpoints?family=win11&product=Windows%2011%20Pro&version=25H2' })).json();
      assert.deepEqual(pro25.items.map((x: { id: string }) => x.id), ['s-1']);
      const all25 = (await t4.call({ url: '/v1/endpoints?version=25H2' })).json();
      assert.equal(all25.total, 2);
      const srv = (await t4.call({ url: '/v1/endpoints?product=Windows%20Server%202016%20Standard&version=__none__' })).json();
      assert.deepEqual(srv.items.map((x: { id: string }) => x.id), ['s-4']);

      // 方案 B: incidentId 格式驗證與正規化
      assert.equal((await t4.call({ method: 'PUT', url: '/v1/endpoint-marks/s-1', payload: { kind: 'tracking', incidentId: 'BAD-1' } })).statusCode, 400);
      const putOk = await t4.call({
        method: 'PUT',
        url: '/v1/endpoint-marks/s-1',
        payload: { kind: 'tracking', note: '已開單追蹤', until: '2026-12-31', incidentId: 'inc-2026-0012' },
      });
      assert.equal(putOk.statusCode, 200, putOk.body);
      assert.equal(putOk.json().incidentId, 'INC-2026-0012');

      // 關鍵字 q 可查事件單編號
      assert.deepEqual((await t4.call({ url: '/v1/endpoints?q=INC-2026-0012' })).json().items.map((x: { id: string }) => x.id), ['s-1']);

      // F6: CSV 標記時間為 +08:00 格式(並確認 P3–P6 新增欄位存在)
      const csv = (await t4.call({ url: '/v1/endpoints/export?mark=marked' })).body.replace(/^\uFEFF/, '').trim().split('\r\n');
      assert.equal(csv.length, 2);
      const headers = csv[0]!.split(',');
      const row = csv[1]!.split(',');
      const markAtIdx = headers.indexOf('標記時間');
      assert.ok(markAtIdx >= 0, `CSV 應有「標記時間」欄位:${csv[0]}`);
      assert.equal(row[markAtIdx], '2026-12-08T09:14:37+08:00', `標記時間欄應為 +08:00:${csv[1]}`);
      for (const col of ['專區', '防毒狀態', '防毒產品', '系統碟剩餘%', '記憶體(GB)', '最低SSD健康度', 'Agent版本', '政策名稱', '上次開機天數', '久未重開機', 'BIOS日期', '推估機齡(年)', '汰換評估']) {
        assert.ok(headers.includes(col), `CSV 應含欄位 ${col}`);
      }

      // F5: 取消標記時,異動紀錄保留被取消的標記種類、備註、有效日期與事件單編號
      assert.equal((await t4.call({ method: 'DELETE', url: '/v1/endpoint-marks/s-1' })).statusCode, 204);
      const hist = (await t4.call({ url: '/v1/endpoint-mark-history' })).json().items;
      assert.equal(hist[0].action, 'clear');
      assert.equal(hist[0].kind, 'tracking');
      assert.equal(hist[0].note, '已開單追蹤');
      assert.equal(hist[0].until, '2026-12-31');
      assert.equal(hist[0].incidentId, 'INC-2026-0012');

      // 向下相容:舊格式 marks.json(沒有 incidentId 欄)照常讀取
      t4.app.store.endpoints.saveMarks({
        version: 99,
        marks: [{ id: 's-2', computerName: 'W11-ENT-25H2', kind: 'exception', note: '舊標記', until: null, by: 'S1', at: '2026-12-07T00:00:00Z' }],
      });
      const legacy = (await t4.call({ url: '/v1/endpoints?mark=marked' })).json();
      assert.equal(legacy.total, 1);
      assert.equal(legacy.items[0].mark.kind, 'exception');
      assert.equal(legacy.items[0].mark.incidentId, null);
    } finally {
      await t4.close();
    }
  });
});

describe('P3 ~ P6 端點健康、專區、防毒、硬體與 Agent 純函式', () => {
  it('P3 專區判斷:未設定一律 false;無 * 為完整比對,支援 * 萬用字元與 /regex/,分號分隔不切壞 {1,3},無效 regex 記啟動警告', () => {
    assert.equal(isZoneConfigured({ deptCodes: [], namePatterns: [] }), false);
    assert.equal(isInZone('D1', 'IT-PC01', { deptCodes: [], namePatterns: [] }), false);
    const cfg = { deptCodes: ['IT01', 'NET'], namePatterns: ['IT', 'IT-*', '*NET*', '/^NW\\d{1,3}$/'] };
    assert.equal(isZoneConfigured(cfg), true);
    assert.equal(isInZone('it01', 'OTHER-PC', cfg), true);
    // M2: 無 * 為完整比對,IT 不可誤中 WAIT-PC;要子字串用 *NET*
    assert.equal(isInZone('SALES', 'IT', cfg), true);
    assert.equal(isInZone('SALES', 'WAIT-PC', cfg), false);
    assert.equal(isInZone('SALES', 'MY-NET-01', cfg), true);
    assert.equal(isInZone('SALES', 'it-laptop01', cfg), true);
    assert.equal(isInZone('SALES', 'NW002', cfg), true);
    assert.equal(isInZone('SALES', 'NW002-X', cfg), false);
    assert.equal(isInZone('SALES', 'OFFICE-01', cfg), false);
    // 無效正則不應拋錯
    assert.equal(isInZone('SALES', 'OFFICE-01', { deptCodes: [], namePatterns: ['/[invalid/'] }), false);

    // M2 + M3: loadEndpointsConfig 以分號分隔 namePatterns(保留 {1,3}),無效 regex 進 startupWarnings 並略過
    const warnings: string[] = [];
    const loaded = loadEndpointsConfig(
      {
        NETOPS_ENDPOINT_ZONE_DEPT_CODES: 'IT01,NET',
        NETOPS_ENDPOINT_ZONE_NAME_PATTERNS: 'IT-*; /^NW\\d{1,3}$/; /[bad-regex/',
      },
      warnings,
    );
    assert.deepEqual(loaded.zone.deptCodes, ['IT01', 'NET']);
    assert.deepEqual(loaded.zone.namePatterns, ['IT-*', '/^NW\\d{1,3}$/']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /\[bad-regex/);
    assert.equal(isInZone('SALES', 'NW12', loaded.zone), true);
    assert.equal(isInZone('SALES', 'NW1234', loaded.zone), false);
    assert.deepEqual(validateNamePatterns(['IT-*', '/[bad/']), { valid: ['IT-*'], invalid: ['/[bad/'] });
  });

  it('P3 部門代碼:預設 S18*(需求方 2026-12-08 資訊/IT 部門),結尾 * 為前綴比對,設 - 可關閉', () => {
    const def = loadEndpointsConfig({});
    assert.deepEqual(def.zone.deptCodes, ['S18*']);
    assert.equal(isZoneConfigured(def.zone), true);
    assert.equal(isInZone('S1810', 'ANY-PC', def.zone), true);
    assert.equal(isInZone('s1800', 'ANY-PC', def.zone), true);
    assert.equal(isInZone('S2180', 'ANY-PC', def.zone), false);
    assert.equal(isInZone('S118', 'ANY-PC', def.zone), false);
    assert.equal(isInZone(null, 'ANY-PC', def.zone), false);
    // 只有 * 不算規則(不可讓所有部門都進專區)
    assert.equal(isInZone('S2180', 'ANY-PC', { deptCodes: ['*'], namePatterns: [] }), false);
    // 有設定時以設定為準;設 - 關閉部門代碼比對
    assert.deepEqual(loadEndpointsConfig({ NETOPS_ENDPOINT_ZONE_DEPT_CODES: 'S21*,IT01' }).zone.deptCodes, ['S21*', 'IT01']);
    const off = loadEndpointsConfig({ NETOPS_ENDPOINT_ZONE_DEPT_CODES: '-' });
    assert.deepEqual(off.zone.deptCodes, []);
    assert.equal(isZoneConfigured(off.zone), false);
  });

  it('SmartIT §11 #1:compose 傳入空字串的 NETOPS_ENDPOINT_* 視同未設定,與程式預設完全一致', () => {
    const warningsEmpty: string[] = [];
    const warningsUnset: string[] = [];
    const fromUnset = loadEndpointsConfig({}, warningsUnset);
    const fromComposeEmpty = loadEndpointsConfig(
      {
        NETOPS_ENDPOINT_ZONE_DEPT_CODES: '',
        NETOPS_ENDPOINT_ZONE_NAME_PATTERNS: '',
        NETOPS_ENDPOINT_AV_STANDARD_SORTS: '',
        NETOPS_ENDPOINT_DISK_LOW_PCT: '',
        NETOPS_ENDPOINT_MEMORY_LOW_MB: '',
        NETOPS_ENDPOINT_SSD_LOW_HEALTH: '',
        NETOPS_ENDPOINT_REBOOT_DAYS: '',
        NETOPS_ENDPOINT_MACHINE_AGE_YEARS: '',
      },
      warningsEmpty,
    );
    assert.deepEqual(fromComposeEmpty, fromUnset);
    assert.deepEqual(warningsEmpty, []);
    assert.deepEqual(warningsUnset, []);
  });

  it('P4 防毒判斷:沒有防毒 / 只有 Defender / 趨勢科技標準 / 多防毒有任一標準 / 自訂標準', () => {
    assert.deepEqual(evaluateAntivirus([]), { status: 'none', hasDefender: false, items: [] });
    const defOnly = evaluateAntivirus([{ software: 'Windows Defender', version: '4.18', sort: 30 }]);
    assert.equal(defOnly.status, 'nonstandard');
    assert.equal(defOnly.hasDefender, true);
    assert.equal(defOnly.items[0]?.defender, true);
    // 自訂把 Defender (30) 列為標準
    assert.equal(evaluateAntivirus([{ software: 'Windows Defender', version: '4.18', sort: 30 }], [19, 20, 22, 30]).status, 'ok');
    // 多套防毒只要有一套屬標準即為 ok
    const mixed = evaluateAntivirus([
      { software: 'Windows Defender', version: '4.18', sort: 30 },
      { software: 'Trend Micro Apex One', version: '14.0', sort: 22 },
    ]);
    assert.equal(mixed.status, 'ok');
    assert.equal(mixed.hasDefender, true);
    assert.equal(mixed.items.length, 2);
  });

  it('P5 硬體健康:系統碟排除 Remote 與 4194303 上限值、僅在無系統碟列時退回 smartit.hdd、記憶體門檻、僅 isSsd=Y 取最低健康度', () => {
    // 沒有任何系統碟列時退回 smartit.hdd / hdd_free
    const fallback = evaluateHardwareHealth(
      { memoryMb: 8192, diskMb: 200000, diskFreeMb: 10000 },
      [],
      [{ isSsd: null, ssdHealth: 0 }],
    );
    assert.equal(fallback.sysDiskFreePct, 5);
    assert.equal(fallback.diskLow, true);
    assert.equal(fallback.memoryLow, false);
    assert.equal(fallback.minSsdHealth, null, 'isSsd=null 的 ssdHealth=0 不應誤判為 SSD 0%');
    assert.equal(fallback.ssdLow, false);

    // 系統碟列存在但全為 Remote / 4194303 上限值:排除後不誤用 smartit.hdd 總和
    const allExcluded = evaluateHardwareHealth(
      { memoryMb: 8192, diskMb: 200000, diskFreeMb: 10000 },
      [
        { drive: 'Z:\\', type: 'Remote', totalMb: 500000, freeMb: 1000 },
        { drive: 'C:\\', type: 'Fixed', totalMb: 4_194_303, freeMb: 100 },
      ],
      [],
    );
    assert.equal(allExcluded.sysDiskFreePct, null);
    assert.equal(allExcluded.diskLow, false);

    // 多顆磁碟取最低 SSD 健康度,非 SSD 不計入
    const lowAll = evaluateHardwareHealth(
      { memoryMb: 3072, diskMb: 500000, diskFreeMb: 250000 },
      [{ drive: 'C:\\', type: 'Fixed', totalMb: 100000, freeMb: 9000 }],
      [
        { isSsd: 'Y', ssdHealth: 95 },
        { isSsd: 'Y', ssdHealth: 72 },
        { isSsd: 'N', ssdHealth: 10 },
      ],
    );
    assert.equal(lowAll.sysDiskDrive, 'C:\\');
    assert.equal(lowAll.sysDiskFreePct, 9);
    assert.equal(lowAll.diskLow, true);
    assert.equal(lowAll.memoryLow, true);
    assert.equal(lowAll.minSsdHealth, 72);
    assert.equal(lowAll.ssdLow, true);
  });

  it('P6 Agent 版本解析比較與政策判斷(無法解析回 null 不算舊版)', () => {
    const vNew = parseAgentVersion('10.1(10.1.26.0508_20260720)');
    const vOld = parseAgentVersion('10.1(10.1.24.1016_20241016)');
    const vSameNumOlderDate = parseAgentVersion('10.1(10.1.26.0508_20260501)');
    assert.ok(vNew && vOld && vSameNumOlderDate);
    assert.ok(compareAgentVersion(vOld, vNew) < 0);
    assert.ok(compareAgentVersion(vSameNumOlderDate, vNew) < 0);
    assert.equal(parseAgentVersion('bad-version'), null);
    assert.equal(parseAgentVersion(''), null);
    assert.equal(
      findLatestAgentVersion(['bad', '10.1(10.1.24.1016_20241016)', '10.1(10.1.26.0508_20260720)'])?.version,
      '10.1(10.1.26.0508_20260720)',
    );
    assert.equal(isPolicyUnassigned('_policy_unassigned', 'Y'), true);
    assert.equal(isPolicyUnassigned('', 'Y'), true);
    assert.equal(isPolicyUnassigned('default', 'N'), true);
    assert.equal(isPolicyUnassigned('default', 'Y'), false);
  });
});

describe('P3 ~ P6 端點健康 API 整合與篩選', () => {
  it('專區未設定時 configured=false;有設定時回傳專區統計、防毒、硬體、Agent 版本分布與篩選,且不影響既有更新狀態', async () => {
    const snap: SmartItEndpointSnapshot = {
      computers: [
        // p1: IT 專區(部門 D-IT)、更新落後、有趨勢防毒、硬體正常、Agent 最新、有政策;且 userid=SYSTEM 改抓 lastUserId
        computer({
          serial: 'p1',
          computerName: 'NET-01',
          userId: 'SYSTEM',
          lastUserId: 'S112009',
          memoryMb: 16384,
          agentVersion: '10.1(10.1.26.0508_20260720)',
          policyName: 'IT-Policy',
          policyApplySwitch: 'Y',
        }),
        // p2: 非專區、無防毒、系統碟快滿(8%)、記憶體不足(3GB)、SSD 健康度低(65)、Agent 舊版、沒套政策(_policy_unassigned)
        computer({
          serial: 'p2',
          computerName: 'ACC-01',
          userId: 'S200001',
          lastUserId: 'S200001',
          memoryMb: 3072,
          lastBoot: '20261015080000000',
          biosDate: '01/15/2020',
          agentVersion: '10.1(10.1.24.1016_20241016)',
          policyName: '_policy_unassigned',
          policyApplySwitch: 'Y',
        }),
        // p3: IT 專區(名稱 IT-*)、只有 Defender、Agent 無法解析(不應算舊版)、policyApplySwitch=N(算沒套政策)
        computer({
          serial: 'p3',
          computerName: 'IT-NB01',
          userId: 'S200001',
          lastUserId: 'S200001',
          memoryMb: 8192,
          agentVersion: 'unknown-ver',
          policyName: 'Default',
          policyApplySwitch: 'N',
        }),
      ],
      lastHotfix: new Map([
        ['p1', '20260801'], // behind
        ['p2', '20261125'], // ok
        ['p3', '20261125'], // ok
      ]),
      logs: [],
      people: [
        { employeeId: 'S112009', name: '王網管', deptCode: 'D-IT', deptName: '資訊部' },
        { employeeId: 'S200001', name: '李會計', deptCode: 'D-ACC', deptName: '會計部' },
      ],
      antivirus: [
        { serial: 'p1', software: 'Trend Micro Apex One', version: '14.0', sort: 22 },
        { serial: 'p3', software: 'Microsoft Defender', version: '4.18', sort: 30 },
      ],
      systemDisks: [
        { serial: 'p1', drive: 'C:\\', type: 'Fixed', totalMb: 500000, freeMb: 200000 },
        { serial: 'p2', drive: 'C:\\', type: 'Fixed', totalMb: 200000, freeMb: 16000 },
        { serial: 'p3', drive: 'C:\\', type: 'Fixed', totalMb: 4_194_303, freeMb: 100 }, // Remote 上限值應被忽略
      ],
      physicalDisks: [
        { serial: 'p1', model: 'NVMe1', isSsd: 'Y', ssdHealth: 98, usageHours: 1200, capacityMb: 512000 },
        { serial: 'p2', model: 'NVMe2', isSsd: 'Y', ssdHealth: 90, usageHours: 4000, capacityMb: 256000 },
        { serial: 'p2', model: 'NVMe3', isSsd: 'Y', ssdHealth: 65, usageHours: 9000, capacityMb: 256000 },
      ],
    };
    const src: SmartItEndpointSource = {
      async snapshot() {
        return snap;
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };

    // 先驗證「專區未設定」:需求方 2026-12-08 起預設為 S18*(資訊/IT),要關閉部門代碼比對須明確設 `-`
    const tUnconf = await createTestApp({ env: { NETOPS_ENDPOINT_ZONE_DEPT_CODES: '-' }, endpoints: { source: src, now: () => NOW, cooldownMs: 0 } });
    try {
      const s0 = (await tUnconf.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      assert.equal(s0.zone.configured, false);
      assert.equal(s0.zone.total, 0);
      assert.equal(s0.zone.needsAttention, 0);
      const list0 = (await tUnconf.call({ url: '/v1/endpoints?zone=it' })).json();
      assert.equal(list0.total, 0);
    } finally {
      await tUnconf.close();
    }

    // 再驗證「專區已設定」+ 全部 P3–P6 統計與篩選
    const tHealth = await createTestApp({
      endpoints: {
        source: src,
        now: () => NOW,
        cooldownMs: 0,
        zone: { deptCodes: ['D-IT'], namePatterns: ['IT-*'] },
      },
    });
    try {
      const s = (await tHealth.call({ url: '/v1/endpoint-winupdate-summary' })).json();
      // 既有更新狀態與 unmarkedAttention 不受健康規則影響
      assert.deepEqual(s.byStatus, { eol: 0, expiring: 0, behind: 1, ok: 2, unknown: 0 });
      assert.equal(s.unmarkedAttention, 1);

      // P3 專區
      assert.equal(s.zone.configured, true);
      assert.equal(s.zone.total, 2);
      assert.equal(s.zone.needsAttention, 1);

      // P4 防毒
      assert.deepEqual(s.antivirus, { ok: 1, nonstandard: 1, none: 1, defender: 1, noStandard: 2 });

      // P5 硬體健康 + P10 久未重開機與機齡
      assert.deepEqual(s.hardwareHealth, { diskLow: 1, memoryLow: 1, ssdLow: 1 });
      assert.deepEqual(s.lifecycle, { longUptime: 1, replaceAge: 1 });

      // P6 Agent 健康與版本分布
      assert.equal(s.agentHealth.latestVersion, '10.1(10.1.26.0508_20260720)');
      assert.equal(s.agentHealth.outdated, 1); // p3 無法解析不算舊版
      assert.equal(s.agentHealth.noPolicy, 2); // p2(_policy_unassigned) + p3(policyApplySwitch=N)
      assert.equal(s.agentHealth.versions.length, 3);

      // 清單篩選 + SYSTEM 改抓 lastUserId
      const zoneItems = (await tHealth.call({ url: '/v1/endpoints?zone=it' })).json().items;
      assert.deepEqual(zoneItems.map((x: { id: string }) => x.id).sort(), ['p1', 'p3']);
      const p1 = zoneItems.find((x: { id: string }) => x.id === 'p1');
      assert.equal(p1.user.name, '王網管');
      assert.equal(p1.user.deptCode, 'D-IT');
      assert.equal(p1.inZone, true);

      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?av=none' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?av=nonstandard' })).json().items.map((x: { id: string }) => x.id), ['p3']);
      // 需求方 2026-12-08「沒有趨勢科技」卡片:沒有公司標準防毒 = 沒裝 + 非標準
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?av=no-standard' })).json().items.map((x: { id: string }) => x.id).sort(), ['p2', 'p3']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?hw=disk-low' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?hw=memory-low' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?hw=ssd-low' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?lifecycle=long-uptime' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?lifecycle=replace-age' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual((await tHealth.call({ url: '/v1/endpoints?agentHealth=outdated' })).json().items.map((x: { id: string }) => x.id), ['p2']);
      assert.deepEqual(
        (await tHealth.call({ url: '/v1/endpoints?agentHealth=no-policy' })).json().items.map((x: { id: string }) => x.id).sort(),
        ['p2', 'p3'],
      );
      assert.deepEqual(
        (await tHealth.call({ url: `/v1/endpoints?agentVersion=${encodeURIComponent('10.1(10.1.24.1016_20241016)')}` })).json().items.map((x: { id: string }) => x.id),
        ['p2'],
      );
      // 非法 enum 回 400
      assert.equal((await tHealth.call({ url: '/v1/endpoints?av=invalid' })).statusCode, 400);
      assert.equal((await tHealth.call({ url: '/v1/endpoints?hw=invalid' })).statusCode, 400);
      assert.equal((await tHealth.call({ url: '/v1/endpoints?zone=invalid' })).statusCode, 400);
    } finally {
      await tHealth.close();
    }
  });
});
