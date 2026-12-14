/**
 * KB-1b Windows 更新 KB 目錄與標記 API 單元測試(docs/WINUPDATE-KB-PLAN.md §6.1、§6.2、§9、§11 Q9/Q11):
 *   - 純函式:OS 適用比對、SmartIT 安裝分布推算、已被取代不計入推算需要、Windows 7 Q9 停止支援區、CSV 公式防護與 10,000 上限
 *   - Service 與 API:7 支路由、Q11 新 LCU 自動觀察中、樂觀鎖 409、暫緩必填原因、建立 winupdate 事件單(kb key)、狀態變更與已知問題自動寫入時間軸
 *   - 容錯與冷卻:MSRC 連不到沿用舊資料不回 5xx、手動重抓冷卻 10 分鐘(429)、失敗回 424 NETOPS_KB_CATALOG_UNAVAILABLE
 *   - 個資與權限:日誌不印電腦使用者姓名、RBAC 與 OpenAPI 驗證
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AppError } from '../../src/errors.js';
import type {
  EnsureAutoStatusInput,
  KbCatalogStore,
  KbItemRecord,
  KbStatusHistoryRecord,
  KbStatusRecord,
  SetKbStatusInput,
  UpsertKbItemInput,
} from '../../src/infra/db/kb-catalog.js';
import type {
  CreateIncidentDbInput,
  IncidentDetail,
  IncidentRecord,
  IncidentStore,
  NewEntryInput,
} from '../../src/infra/db/incidents.js';
import type { KnownIssuesProvider, KnownIssuesSnapshot } from '../../src/infra/ms-release-health.js';
import type { MsrcCatalogProvider, MsrcCatalogSnapshot, MsrcKbItem } from '../../src/infra/ms-update-catalog.js';
import type { SmartItComputerRow, SmartItEndpointSource } from '../../src/infra/mssql/smartit-endpoints.js';
import {
  buildKbCatalogCsv,
  buildLegacyUnsupportedBlock,
  computeKbCatalogItem,
  matchesMsrcProducts,
  MAX_KB_EXPORT_ROWS,
} from '../../src/modules/endpoints/kb-catalog.js';
import { getIncidentSource, INCIDENT_KEY_TYPES, prepareEvidencePayload } from '../../src/modules/incident/sources.js';
import { createTestApp } from '../helpers.js';

function createMemoryKbStore(): KbCatalogStore {
  const items = new Map<string, KbItemRecord>();
  const statuses = new Map<string, KbStatusRecord>();
  const histories: KbStatusHistoryRecord[] = [];
  let ver = 1;
  const nextVer = () => (ver++).toString(16).padStart(16, '0');

  return {
    async listItems() {
      return [...items.values()];
    },
    async getItem(kb) {
      return items.get(kb) ?? null;
    },
    async upsertItems(list: readonly UpsertKbItemInput[]) {
      for (const x of list) {
        items.set(x.kb, {
          kb: x.kb,
          title: x.title,
          category: x.category,
          isLcu: x.isLcu,
          publishedAt: x.publishedAt,
          products: [...x.products],
          supersedes: [...x.supersedes],
          supersededBy: [...x.supersededBy],
          cveCount: x.cveCount,
          cves: [...x.cves],
          maxSeverity: x.maxSeverity,
          infoUrl: x.infoUrl,
          source: x.source,
          releaseId: x.releaseId,
          updatedAt: x.updatedAt.toISOString(),
        });
      }
      return { upserted: list.length };
    },
    async listStatuses() {
      return [...statuses.values()];
    },
    async getStatus(kb) {
      return statuses.get(kb) ?? null;
    },
    async setStatus(input: SetKbStatusInput) {
      if (!items.has(input.kb)) throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到 ${input.kb}`);
      const cur = statuses.get(input.kb) ?? null;
      if (cur) {
        if (!input.expectedVersion || cur.version !== input.expectedVersion) {
          throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', '版本衝突');
        }
      } else if (input.expectedVersion) {
        throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', '版本衝突');
      }
      const saved: KbStatusRecord = {
        kb: input.kb,
        status: input.status,
        reason: input.reason,
        until: input.until,
        incidentId: input.incidentId,
        updatedAt: input.at.toISOString(),
        updatedBy: input.actor,
        version: nextVer(),
      };
      statuses.set(input.kb, saved);
      histories.push({
        id: histories.length + 1,
        kb: input.kb,
        fromStatus: cur?.status ?? null,
        toStatus: input.status,
        reason: input.reason,
        until: input.until,
        incidentId: input.incidentId,
        by: input.actor,
        at: input.at.toISOString(),
        meta: input.meta ?? null,
      });
      return { status: saved, previousStatus: cur?.status ?? null };
    },
    async ensureAutoStatus(input: EnsureAutoStatusInput) {
      const cur = statuses.get(input.kb);
      if (cur) return { created: false, status: cur };
      const saved: KbStatusRecord = {
        kb: input.kb,
        status: input.status,
        reason: input.reason,
        until: null,
        incidentId: null,
        updatedAt: input.at.toISOString(),
        updatedBy: { emp: 'system', name: '系統自動' },
        version: nextVer(),
      };
      statuses.set(input.kb, saved);
      histories.push({
        id: histories.length + 1,
        kb: input.kb,
        fromStatus: null,
        toStatus: input.status,
        reason: input.reason,
        until: null,
        incidentId: null,
        by: { emp: 'system', name: '系統自動' },
        at: input.at.toISOString(),
        meta: input.meta ?? null,
      });
      return { created: true, status: saved };
    },
    async listHistory(kb, limit = 200) {
      return histories
        .filter((h) => h.kb === kb)
        .reverse()
        .slice(0, limit);
    },
  };
}

function createMemoryIncidentStore(): IncidentStore & { entriesOf(code: string): { by: { emp: string; name: string }; text: string | null }[] } {
  const map = new Map<string, IncidentDetail>();
  let seq = 1;
  return {
    entriesOf(code) {
      return (map.get(code)?.entries ?? []).map((e) => ({ by: e.by, text: e.text }));
    },
    async create(input: CreateIncidentDbInput) {
      const id = `INC-${input.year}-${String(seq++).padStart(4, '0')}`;
      const detail: IncidentDetail = {
        id,
        dbId: seq,
        title: input.title,
        severity: input.severity,
        category: input.category,
        status: 'open',
        sources: [...input.sources],
        keys: [...input.keys],
        occurredFrom: input.occurredFrom?.toISOString() ?? null,
        occurredTo: input.occurredTo?.toISOString() ?? null,
        assignee: input.assignee,
        openedAt: input.openedAt.toISOString(),
        openedBy: input.openedBy,
        resolvedAt: null,
        resolution: null,
        rootCause: null,
        updatedAt: input.openedAt.toISOString(),
        updatedByEmp: input.openedBy.emp,
        version: '0000000000000001',
        evidence: input.evidence.map((e, i) => ({
          id: i + 1,
          source: e.source,
          kind: e.kind,
          eventFrom: e.eventFrom,
          eventTo: e.eventTo,
          summary: e.summary,
          data: JSON.parse(e.serializedData) as Record<string, unknown>,
          link: e.link,
          capturedAt: e.capturedAt.toISOString(),
          capturedBy: e.capturedBy,
        })),
        entries: input.entries.map((e, i) => ({
          id: i + 1,
          at: e.at.toISOString(),
          by: e.by,
          type: e.type,
          text: e.text,
          meta: e.meta,
        })),
      };
      map.set(id, detail);
      return detail;
    },
    async getByCode(code) {
      return map.get(code) ?? null;
    },
    async list() {
      const items: IncidentRecord[] = [...map.values()];
      return { items, total: items.length, page: 1, pageSize: 50 };
    },
    async findOpenByKey(keyType, keyValue) {
      const norm = keyValue.toLowerCase();
      return [...map.values()].filter(
        (i) => (i.status === 'open' || i.status === 'investigating') && i.keys.some((k) => k.type === keyType && k.value.toLowerCase() === norm),
      );
    },
    async update() {
      return null;
    },
    async addEntry(code: string, entry: NewEntryInput) {
      const inc = map.get(code);
      if (!inc) return null;
      const rec = { id: inc.entries.length + 1, at: entry.at.toISOString(), by: entry.by, type: entry.type, text: entry.text, meta: entry.meta };
      inc.entries.push(rec);
      return { entry: rec, incident: inc };
    },
    async addEvidence() {
      return null;
    },
    async timeline() {
      return { items: [], truncated: false };
    },
    async calendar(month) {
      return { month, days: [] };
    },
    async stats() {
      return { opened: 0, resolved: 0, open: 0, investigating: 0, falsePositive: 0, avgResolveMinutes: null, byCategory: {}, bySeverity: {}, bySource: {} };
    },
  };
}

const sampleComputer = (over: Partial<SmartItComputerRow>): SmartItComputerRow => ({
  serial: 'ser-1',
  computerName: 'PC-01',
  userId: 'S112009',
  lastUserId: null,
  ip: '10.10.112.11',
  mac: 'AA:BB:CC:DD:EE:01',
  domain: 'gsmc.com.tw',
  os: 'Windows 11 Pro',
  osDisplayVersion: '24H2',
  osBuild: '26100.2605',
  cpu: 'i7',
  cpuCores: 8,
  memoryMb: 16384,
  diskMb: 512000,
  diskFreeMb: 200000,
  manufacturer: 'Dell',
  model: 'OptiPlex',
  serialNumber: 'SN1',
  lastBoot: '20261214010000',
  auditDate: '20261214010000',
  firstSeen: '20250101000000',
  agentVersion: '5.0.0',
  policyName: 'Default',
  agentOnline: 'Y',
  agentLastCheck: '20261214010000',
  ...over,
});

const SAMPLE_MSRC_ITEMS: MsrcKbItem[] = [
  {
    kb: 'KB5135566',
    title: '2026-Dec 累積安全性更新 KB5135566（Windows 11 24H2 / Windows 11 25H2）',
    category: 'os-quality',
    isLcu: true,
    publishedAt: '2026-12-08',
    products: ['Windows 11 Version 24H2 for x64-based Systems', 'Windows 11 Version 25H2 for x64-based Systems'],
    supersedes: ['KB5132061'],
    supersededBy: [],
    cveCount: 2,
    cves: [
      { cve: 'CVE-2026-90001', severity: 'critical', title: 'Kernel RCE' },
      { cve: 'CVE-2026-90002', severity: 'important', title: 'EoP' },
    ],
    maxSeverity: 'critical',
    infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5135566',
    releaseId: '2026-Dec',
  },
  {
    kb: 'KB5132061',
    title: '2026-Nov 累積安全性更新 KB5132061（Windows 11 24H2）',
    category: 'os-quality',
    isLcu: true,
    publishedAt: '2026-11-10',
    products: ['Windows 11 Version 24H2 for x64-based Systems'],
    supersedes: [],
    supersededBy: ['KB5135566'],
    cveCount: 1,
    cves: [{ cve: 'CVE-2026-80001', severity: 'important' }],
    maxSeverity: 'important',
    infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5132061',
    releaseId: '2026-Nov',
  },
];

describe('KB-1b 純函式:OS 適用比對、分布推算、Win7 停止支援區、CSV 與事件單來源', () => {
  it('matchesMsrcProducts 精準對應 Win11 / Win10 / LTSC / Server,並排除 Windows 7(Q9)', () => {
    assert.equal(
      matchesMsrcProducts({ family: 'win11', product: 'Windows 11 Pro', version: '24H2', build: 26100 }, [
        'Windows 11 Version 24H2 for x64-based Systems',
      ]),
      true,
    );
    assert.equal(
      matchesMsrcProducts({ family: 'win11', product: 'Windows 11 Pro', version: '23H2', build: 22631 }, [
        'Windows 11 Version 24H2 for x64-based Systems',
      ]),
      false,
    );
    assert.equal(
      matchesMsrcProducts({ family: 'win10-ltsc', product: 'Windows 10 Enterprise LTSC 2019', version: 'LTSC 2019', build: 17763 }, [
        'Windows 10 Version 1809 for x64-based Systems',
      ]),
      true,
    );
    assert.equal(
      matchesMsrcProducts({ family: 'server', product: 'Windows Server 2012 Standard', version: null, build: 9200 }, [
        'Windows Server 2012 R2',
      ]),
      false,
    );
    assert.equal(
      matchesMsrcProducts({ family: 'legacy', product: 'Windows 7 Professional', version: null, build: 7601 }, [
        'Windows 7 for x64-based Systems Service Pack 1',
      ]),
      false,
      'Windows 7 不計入推算需要未裝',
    );
  });

  it('事件單來源新增 winupdate 與 kb key 類型', () => {
    assert.ok((INCIDENT_KEY_TYPES as readonly string[]).includes('kb'));
    const src = getIncidentSource('winupdate');
    assert.equal(src.code, 'winupdate');
    const prep = prepareEvidencePayload({
      source: 'winupdate',
      kind: 'kb',
      data: { kb: 'kb5135566', title: 'LCU', userName: '應被過濾的個資' },
    });
    assert.deepEqual(prep.keys, [{ type: 'kb', value: 'KB5135566' }]);
    assert.equal('userName' in prep.sanitizedData, false);
  });

  it('CSV 公式防護與超過 10,000 筆上限回 422', () => {
    const view = computeKbCatalogItem(
      {
        kb: 'KB5135566',
        title: '=HYPERLINK("http://evil")',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 1,
        cves: [],
        maxSeverity: 'critical',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Dec',
        updatedAt: '2026-12-14T00:00:00Z',
      },
      null,
      [],
      true,
      [],
      '2026-12-14',
    );
    const csv = buildKbCatalogCsv([view]);
    assert.ok(csv.includes("'=HYPERLINK"), '公式字元應加上單引號防護');

    const tooMany = Array.from({ length: MAX_KB_EXPORT_ROWS + 1 }, () => view);
    assert.throws(
      () => buildKbCatalogCsv(tooMany),
      (err: unknown) => err instanceof AppError && err.status === 422 && err.code === 'NETOPS_EXPORT_TOO_LARGE',
    );
  });

  it('buildLegacyUnsupportedBlock 僅收錄 Windows 7 電腦(Q9)', () => {
    const block = buildLegacyUnsupportedBlock([
      {
        id: 'w7',
        computerName: 'OLD-PC01',
        ip: '10.10.112.99',
        os: { family: 'legacy', product: 'Windows 7 Professional', version: null, build: 7601, revision: null, supportEnd: '2020-01-14', estimated: false, esuEnd: null, buildText: '7601' },
        user: { account: 'S1', employeeId: 'S1', name: '王小明', deptCode: 'S18', department: '資訊' },
        agent: { online: false, lastCheckAt: null, stale: true },
        installedKbs: new Set(),
        failedKbs: new Set(),
      },
    ]);
    assert.equal(block.count, 1);
    assert.equal(block.items[0]?.computerName, 'OLD-PC01');
  });
});

describe('KB-1b API 整合測試(7 支路由、Q11、樂觀鎖、事件單連動、冷卻、無個資日誌)', () => {
  it('完整流程:同步 Q11 自動觀察中、列表/明細/端點/CSV、改狀態(暫緩必填/樂觀鎖/開事件單/自動時間軸)、冷卻與降級', async () => {
    let nowMs = Date.parse('2026-12-14T02:00:00Z');
    const kbStore = createMemoryKbStore();
    const incStore = createMemoryIncidentStore();
    const logLines: string[] = [];

    let msrcFail = false;
    let msrcSnap: MsrcCatalogSnapshot = {
      state: 'ready',
      fetchedAt: '2026-12-14T01:00:00.000Z',
      lastError: null,
      lastErrorAt: null,
      releasesTotal: 2,
      releasesOk: 2,
      releaseIds: ['2026-Dec', '2026-Nov'],
      skipped: 0,
      items: SAMPLE_MSRC_ITEMS,
    };
    const msrcProvider: MsrcCatalogProvider = {
      getSnapshot: () => msrcSnap,
      async refresh() {
        if (msrcFail) {
          msrcSnap = {
            ...msrcSnap,
            state: 'error',
            releasesOk: 0,
            lastError: '無法取得 MSRC 更新清單（連線逾時）',
            lastErrorAt: new Date(nowMs).toISOString(),
          };
          return msrcSnap;
        }
        msrcSnap = {
          ...msrcSnap,
          state: 'ready',
          fetchedAt: new Date(nowMs).toISOString(),
          releasesOk: 2,
          lastError: null,
          lastErrorAt: null,
        };
        return msrcSnap;
      },
      start() {},
      stop() {},
    };

    let kiSnap: KnownIssuesSnapshot = {
      state: 'ready',
      fetchedAt: '2026-12-14T01:00:00.000Z',
      lastError: null,
      lastErrorAt: null,
      sourcesTotal: 1,
      sourcesOk: 1,
      skippedRows: 0,
      issues: [],
    };
    const knownIssuesProvider: KnownIssuesProvider = {
      getSnapshot: () => kiSnap,
      refresh: async () => kiSnap,
      start() {},
      stop() {},
    };

    const smartitSource: SmartItEndpointSource = {
      async snapshot() {
        return {
          computers: [
            sampleComputer({ serial: 'pc-1', computerName: 'IT-01', userId: 'S112009', os: 'Windows 11 Pro', osDisplayVersion: '24H2', osBuild: '26100.2605' }),
            sampleComputer({ serial: 'pc-2', computerName: 'IT-02', userId: 'S112010', os: 'Windows 11 Pro', osDisplayVersion: '24H2', osBuild: '26100.2000' }),
            sampleComputer({ serial: 'pc-3', computerName: 'OLD-W7', userId: 'S112011', os: 'Windows 7 Professional', osDisplayVersion: '', osBuild: '7601' }),
          ],
          lastHotfix: new Map([['pc-1', '20261210']]),
          installedHotfixes: new Map([
            ['pc-1', ['KB5135566', 'KB5000001']],
            ['pc-2', ['KB5132061']],
          ]),
          logs: [
            {
              serial: 'pc-1',
              type: 1,
              result: 'Succeeded',
              title: '2026-12 適用於 x64 系統 Windows 11 Version 24H2 的累積更新 (KB5135566)',
              installDate: '2026/12/10 09:00:00',
            },
          ],
          people: [
            { employeeId: 'S112009', name: '機密姓名甲', deptCode: 'S18', deptName: '資訊部' },
            { employeeId: 'S112010', name: '機密姓名乙', deptCode: 'S18', deptName: '資訊部' },
            { employeeId: 'S112011', name: '機密姓名丙', deptCode: 'S14', deptName: '管理部' },
          ],
        };
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };

    const t = await createTestApp({
      endpoints: { source: smartitSource, knownIssues: knownIssuesProvider, warm: false, now: () => nowMs },
      incidentStore: incStore,
      kbCatalog: { store: kbStore, msrc: msrcProvider, schedule: false, cooldownSec: 600, now: () => nowMs },
      logStream: { write: (m) => logLines.push(m) },
      env: { LOG_LEVEL: 'info' },
    });

    try {
      // 1. 手動重抓:觸發同步 + Q11 新 LCU 自動進觀察中
      const ref1 = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(ref1.statusCode, 200);
      assert.equal(ref1.json().autoObservingCount, 2);

      // 2. 10 分鐘冷卻內再呼叫回 429 NETOPS_KB_CATALOG_COOLDOWN
      const refCool = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refCool.statusCode, 429);
      assert.equal(refCool.json().code, 'NETOPS_KB_CATALOG_COOLDOWN');
      assert.ok(refCool.json().details.retryAfter > 0);

      // 3. GET /v1/kbs:包含 MSRC + SmartIT 出現過的 KB5000001、Win7 停止支援區、推算需要台數
      const listRes = await t.call({ url: '/v1/kbs' });
      assert.equal(listRes.statusCode, 200);
      const listBody = listRes.json();
      assert.equal(listBody.legacyUnsupported.count, 1);
      assert.equal(listBody.legacyUnsupported.items[0].computerName, 'OLD-W7');
      assert.equal(listBody.summary.observing, 2);
      assert.match(listBody.sources.estimationNote, /SmartIT/);

      const kbDec = listBody.items.find((x: { kb: string }) => x.kb === 'KB5135566');
      assert.ok(kbDec);
      assert.equal(kbDec.installedCount, 1);
      assert.equal(kbDec.neededCount, 1, 'pc-2 為 Win11 24H2 且未裝 KB5135566,Win7 不算');
      assert.equal(kbDec.companyStatus.status, 'observing');

      // 被取代的 KB5132061:pc-1 已裝 KB5135566 所以不再算需要未裝
      const kbNov = listBody.items.find((x: { kb: string }) => x.kb === 'KB5132061');
      assert.ok(kbNov);
      assert.equal(kbNov.installedCount, 1);
      assert.equal(kbNov.neededCount, 0, 'pc-1 已裝取代版 KB5135566,不重算需要');

      // SmartIT-only KB5000001:沒有 MSRC 產品資訊,neededCount 應為 null
      const kbSm = listBody.items.find((x: { kb: string }) => x.kb === 'KB5000001');
      assert.ok(kbSm);
      assert.equal(kbSm.installedCount, 1);
      assert.equal(kbSm.neededCount, null);

      // 4. GET /v1/kbs/:kb/endpoints 篩選 needed
      const epRes = await t.call({ url: '/v1/kbs/KB5135566/endpoints?state=needed' });
      assert.equal(epRes.statusCode, 200);
      assert.equal(epRes.json().total, 1);
      assert.equal(epRes.json().items[0].computerName, 'IT-02');

      // 5. PUT /v1/kbs/:kb/status:暫緩未填原因回 400
      const badPause = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'paused', version: kbDec.companyStatus.version },
      });
      assert.equal(badPause.statusCode, 400);

      // 6. 樂觀鎖版本錯誤回 409
      const badVer = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'approved', version: 'ffffffffffffffff' },
      });
      assert.equal(badVer.statusCode, 409);
      assert.equal(badVer.json().code, 'NETOPS_KB_STATUS_VERSION_CONFLICT');

      // 7. 開始觀察並勾選建立事件單
      const obsWithInc = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'observing', version: kbDec.companyStatus.version, reason: '開始 7 天觀察', createIncident: true },
      });
      assert.equal(obsWithInc.statusCode, 200);
      const incId = obsWithInc.json().createdIncidentId as string;
      assert.match(incId, /^INC-2026-\d{4}$/);
      const verAfterObs = obsWithInc.json().companyStatus.version as string;

      // 8. 後續狀態變更為暫緩:自動寫入事件單時間軸與歷程
      const paused = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'paused', version: verAfterObs, reason: '等待微軟修補印表機問題', until: '2026-12-31' },
      });
      assert.equal(paused.statusCode, 200);
      assert.equal(paused.json().companyStatus.status, 'paused');
      const incEntries = incStore.entriesOf(incId);
      assert.ok(incEntries.some((e) => (e.text ?? '').includes('KB 狀態變更') && (e.text ?? '').includes('暫緩')));

      // 9. 微軟新增已知問題後重抓:自動寫入事件單時間軸
      nowMs += 601_000;
      kiSnap = {
        ...kiSnap,
        issues: [
          {
            id: 'ms-9999',
            title: 'USB printer may stop responding after KB5135566',
            summary: 'Printer issue',
            status: 'confirmed',
            rawStatus: 'Confirmed',
            affectedVersions: ['Windows 11 24H2'],
            kbs: ['KB5135566'],
            resolvedByKbs: [],
            originatingBuilds: [],
            lastUpdated: '2026-12-14',
            sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2',
          },
        ],
      };
      const ref2 = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(ref2.statusCode, 200);
      const incEntriesAfterKi = incStore.entriesOf(incId);
      assert.ok(incEntriesAfterKi.some((e) => e.by.emp === 'system' && (e.text ?? '').includes('USB printer')));

      // 10. 歷程、明細與匯出 CSV、404
      const histRes = await t.call({ url: '/v1/kbs/KB5135566/history' });
      assert.equal(histRes.statusCode, 200);
      assert.equal(histRes.json().items.length, 3);
      const detailRes = await t.call({ url: '/v1/kbs/KB5135566' });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json().knownIssueCount, 1);
      const notFound = await t.call({ url: '/v1/kbs/KB9999999' });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json().code, 'NETOPS_KB_NOT_FOUND');

      const csvRes = await t.call({ url: '/v1/kbs/export' });
      assert.equal(csvRes.statusCode, 200);
      assert.match(String(csvRes.headers['content-type']), /text\/csv/);
      assert.ok(csvRes.body.includes('KB5135566'));

      // 11. MSRC 連不到時:手動重抓回 424,但 GET /v1/kbs 仍回 200 並沿用舊資料 + 標示 lastError
      nowMs += 601_000;
      msrcFail = true;
      const refFail = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refFail.statusCode, 424);
      assert.equal(refFail.json().code, 'NETOPS_KB_CATALOG_UNAVAILABLE');
      const listAfterFail = await t.call({ url: '/v1/kbs' });
      assert.equal(listAfterFail.statusCode, 200);
      assert.ok(listAfterFail.json().items.length >= 2);
      assert.match(listAfterFail.json().sources.msrc.lastError, /連線逾時/);

      // 12. 日誌不得印出電腦使用者姓名(個資保護)
      const allLogs = logLines.join('\n');
      for (const pii of ['機密姓名甲', '機密姓名乙', '機密姓名丙']) {
        assert.equal(allLogs.includes(pii), false, `日誌不得印出個資:${pii}`);
      }
    } finally {
      await t.close();
    }
  });

  it('deploy/gateway-rbac.yaml 正確綁定 netops.kb-catalog.{read,write} 且僅授予 netops-admin', () => {
    const yaml = fs.readFileSync(path.resolve('../deploy/gateway-rbac.yaml'), 'utf8');
    assert.match(yaml, /code:\s*netops\.winupdate-page\.read[^\n]*includes:\s*\[netops\.endpoint\.read,\s*netops\.kb-catalog\.read\]/);
    assert.match(yaml, /code:\s*netops\.winupdate-kb\.mark[^\n]*includes:\s*\[netops\.kb-catalog\.write,\s*netops\.kb-catalog\.read\]/);
    const viewerSection = yaml.split('- code: netops-viewer')[1] ?? '';
    assert.equal(viewerSection.includes('winupdate-kb'), false, 'netops-viewer 不得擁有 KB 標記權限');
    assert.equal(viewerSection.includes('kb-catalog'), false, 'netops-viewer 不得擁有 KB 目錄權限');
  });
});
