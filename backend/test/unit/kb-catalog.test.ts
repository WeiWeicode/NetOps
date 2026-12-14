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
  AppendKbHistoryInput,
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
  buildSupersededClosure,
  computeKbCatalogItem,
  evaluateEndpointKbState,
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
        const cur = items.get(x.kb);
        // 同步 SQL Server M1 規則:既有 publishedAt 較早時保留原本的 title / publishedAt / releaseId
        const keepOld = Boolean(cur?.publishedAt) && (x.publishedAt === null || cur!.publishedAt! < x.publishedAt);
        items.set(x.kb, {
          kb: x.kb,
          title: keepOld ? cur!.title : x.title,
          category: x.category,
          isLcu: x.isLcu,
          publishedAt: keepOld ? cur!.publishedAt : x.publishedAt,
          products: [...x.products],
          supersedes: [...x.supersedes],
          supersededBy: [...x.supersededBy],
          cveCount: x.cveCount,
          cves: [...x.cves],
          maxSeverity: x.maxSeverity,
          infoUrl: x.infoUrl,
          source: x.source,
          releaseId: keepOld ? cur!.releaseId : x.releaseId,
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
      if (input.recordHistory !== false) {
        const fromStatus = input.fromStatusOverride !== undefined ? input.fromStatusOverride : (cur?.status ?? null);
        histories.push({
          id: histories.length + 1,
          kb: input.kb,
          fromStatus,
          toStatus: input.status,
          reason: input.reason,
          until: input.until,
          incidentId: input.incidentId,
          by: input.actor,
          at: input.at.toISOString(),
          meta: input.meta ?? null,
        });
      }
      return { status: saved, previousStatus: cur?.status ?? null };
    },
    async appendHistory(input: AppendKbHistoryInput) {
      histories.push({
        id: histories.length + 1,
        kb: input.kb,
        fromStatus: input.fromStatus,
        toStatus: input.toStatus,
        reason: input.reason,
        until: input.until,
        incidentId: input.incidentId,
        by: input.actor,
        at: input.at.toISOString(),
        meta: input.meta ?? null,
      });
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

  it('buildSupersededClosure 支援 4 個月 LCU 鏈傳遞取代與循環保護(!316 M1)', () => {
    const products = ['Windows 11 Version 24H2 for x64-based Systems'];
    const chain = [
      { kb: 'KB5100001', products, supersededBy: ['KB5100002'] },
      { kb: 'KB5100002', products, supersededBy: ['KB5100003'] },
      { kb: 'KB5100003', products, supersededBy: ['KB5100004'] },
      { kb: 'KB5100004', products, supersededBy: [] },
      // 循環保護:X ↔ Y
      { kb: 'KB5900001', products, supersededBy: ['KB5900002'] },
      { kb: 'KB5900002', products, supersededBy: ['KB5900001'] },
    ];
    const closure = buildSupersededClosure(chain);
    assert.deepEqual([...(closure.get('KB5100001') ?? [])].sort(), ['KB5100002', 'KB5100003', 'KB5100004']);
    assert.deepEqual([...(closure.get('KB5100002') ?? [])].sort(), ['KB5100003', 'KB5100004']);
    assert.deepEqual([...(closure.get('KB5100003') ?? [])].sort(), ['KB5100004']);
    assert.deepEqual([...(closure.get('KB5100004') ?? [])], []);
    assert.deepEqual([...(closure.get('KB5900001') ?? [])], ['KB5900002']);

    const makeEp = (installed: string[]) => ({
      id: 'ep-1',
      computerName: 'PC-LCU',
      ip: '10.10.1.1',
      os: { family: 'win11' as const, product: 'Windows 11 Pro', version: '24H2', build: 26100, revision: null, supportEnd: null, estimated: false, esuEnd: null, buildText: '26100' },
      user: { account: null, employeeId: null, name: null, deptCode: null, department: null },
      agent: { online: true, lastCheckAt: null, stale: false },
      installedKbs: new Set(installed),
      failedKbs: new Set<string>(),
    });

    // 只裝 D(KB5100004):A、B、C 全部回 none,D 回 installed
    const epD = makeEp(['KB5100004']);
    assert.equal(evaluateEndpointKbState(epD, chain[0]!, closure.get('KB5100001')), 'none');
    assert.equal(evaluateEndpointKbState(epD, chain[1]!, closure.get('KB5100002')), 'none');
    assert.equal(evaluateEndpointKbState(epD, chain[2]!, closure.get('KB5100003')), 'none');
    assert.equal(evaluateEndpointKbState(epD, chain[3]!, closure.get('KB5100004')), 'installed');

    // 只裝 B(KB5100002):A 回 none,B 回 installed,C 與 D 回 needed
    const epB = makeEp(['KB5100002']);
    assert.equal(evaluateEndpointKbState(epB, chain[0]!, closure.get('KB5100001')), 'none');
    assert.equal(evaluateEndpointKbState(epB, chain[1]!, closure.get('KB5100002')), 'installed');
    assert.equal(evaluateEndpointKbState(epB, chain[2]!, closure.get('KB5100003')), 'needed');
    assert.equal(evaluateEndpointKbState(epB, chain[3]!, closure.get('KB5100004')), 'needed');

    // 循環時不會無限迴圈
    const epNone = makeEp([]);
    assert.equal(evaluateEndpointKbState(epNone, chain[4]!, closure.get('KB5900001')), 'needed');
  });
});

describe('KB-1b API 整合測試(7 支路由、Q11、樂觀鎖、事件單連動、冷卻、無個資日誌)', () => {
  it('完整流程:同步 Q11 自動觀察中、列表/明細/端點/CSV、改狀態(暫緩必填/樂觀鎖/開事件單/自動時間軸)、冷卻與降級', async () => {
    let nowMs = Date.parse('2026-12-14T02:00:00Z');
    const kbStore = createMemoryKbStore();
    const incStore = createMemoryIncidentStore();
    const logLines: string[] = [];

    let msrcFail = false;
    let msrcSyncCount = 0;
    let pendingRefresh: Promise<unknown> = Promise.resolve();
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
    const msrcFactory = (onSynced: () => Promise<void>): MsrcCatalogProvider => ({
      getSnapshot: () => msrcSnap,
      async refresh() {
        const task = (async () => {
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
          msrcSyncCount++;
          await onSynced();
          return msrcSnap;
        })();
        pendingRefresh = task;
        return task;
      },
      start() {},
      stop() {},
    });

    let kiSnap: KnownIssuesSnapshot = {
      state: 'empty',
      fetchedAt: null,
      lastError: null,
      lastErrorAt: null,
      sourcesTotal: 1,
      sourcesOk: 0,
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
      kbCatalog: { store: kbStore, msrcFactory, schedule: false, cooldownSec: 600, now: () => nowMs },
      logStream: { write: (m) => logLines.push(m) },
      env: { LOG_LEVEL: 'info' },
    });

    try {
      // 1. 手動重抓(!316 M2/S1):立即回 202,背景透過 onSynced 同步一次(不重複跑兩次)
      const ref1 = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(ref1.statusCode, 202);
      assert.equal(ref1.json().accepted, true);
      assert.equal(ref1.json().retryAfter, 600);
      assert.ok(ref1.json().startedAt);
      await pendingRefresh;
      assert.equal(msrcSyncCount, 1);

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

      // SmartIT-only KB5000001:沒有 MSRC 產品資訊,neededCount 與 publishedAt 均為 null(!316 S10)
      const kbSm = listBody.items.find((x: { kb: string }) => x.kb === 'KB5000001');
      assert.ok(kbSm);
      assert.equal(kbSm.installedCount, 1);
      assert.equal(kbSm.neededCount, null);
      assert.equal(kbSm.publishedAt, null, '只在 SmartIT 出現的 KB publishedAt 應為 null');

      // 4. GET /v1/kbs/:kb/endpoints 篩選 needed
      const epRes = await t.call({ url: '/v1/kbs/KB5135566/endpoints?state=needed' });
      assert.equal(epRes.statusCode, 200);
      assert.equal(epRes.json().total, 1);
      assert.equal(epRes.json().items[0].computerName, 'IT-02');

      // 5. PUT /v1/kbs/:kb/status:暫緩未填原因回 400;不存在的 incidentId 或不同 KB 的事件單回 400(!316 S4)
      const badPause = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'paused', version: kbDec.companyStatus.version },
      });
      assert.equal(badPause.statusCode, 400);

      const badIncMissing = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'observing', version: kbDec.companyStatus.version, incidentId: 'INC-2026-9999' },
      });
      assert.equal(badIncMissing.statusCode, 400);
      assert.equal(badIncMissing.json().code, 'VALIDATION_FAILED');

      // 建立一張關聯其他 KB 的事件單,確認綁定到 KB5135566 會被拒絕(400)
      const otherInc = await incStore.create({
        year: 2026,
        title: '其他 KB 觀察',
        severity: 'medium',
        category: 'other',
        sources: ['winupdate'],
        keys: [{ type: 'kb', value: 'KB5132061' }],
        occurredFrom: null,
        occurredTo: null,
        assignee: null,
        openedAt: new Date(nowMs),
        openedBy: { emp: 'S112009', name: '測試人員' },
        evidence: [],
        entries: [],
      });
      const badIncWrongKb = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'observing', version: kbDec.companyStatus.version, incidentId: otherInc.id },
      });
      assert.equal(badIncWrongKb.statusCode, 400);
      assert.equal(badIncWrongKb.json().code, 'VALIDATION_FAILED');

      // 6. 樂觀鎖版本錯誤回 409
      const badVer = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'approved', version: 'ffffffffffffffff' },
      });
      assert.equal(badVer.statusCode, 409);
      assert.equal(badVer.json().code, 'NETOPS_KB_STATUS_VERSION_CONFLICT');

      // 7. 開始觀察並勾選建立事件單(!316 S5:先 setStatus 成功再建事件單並回寫 incidentId)
      const obsWithInc = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: { status: 'observing', version: kbDec.companyStatus.version, reason: '開始 7 天觀察', createIncident: true },
      });
      assert.equal(obsWithInc.statusCode, 200);
      const incId = obsWithInc.json().createdIncidentId as string;
      assert.match(incId, /^INC-2026-\d{4}$/);
      assert.equal(obsWithInc.json().companyStatus.incidentId, incId);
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

      // 9. !316 S8:首次 Release Health state='empty' 不建基準;轉 ready 時先收既有問題為基準(不補寫),後續再新增才寫入時間軸
      nowMs += 601_000;
      kiSnap = {
        state: 'ready',
        fetchedAt: new Date(nowMs).toISOString(),
        lastError: null,
        lastErrorAt: null,
        sourcesTotal: 1,
        sourcesOk: 1,
        skippedRows: 0,
        issues: [
          {
            id: 'ms-baseline',
            title: 'Existing known issue before seed',
            summary: 'Baseline',
            status: 'investigating',
            rawStatus: 'Investigating',
            affectedVersions: ['Windows 11 24H2'],
            kbs: ['KB5135566'],
            resolvedByKbs: [],
            originatingBuilds: [],
            lastUpdated: '2026-12-10',
            sourceUrl: 'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2',
          },
        ],
      };
      const refSeed = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refSeed.statusCode, 202);
      await pendingRefresh;
      assert.equal(
        incStore.entriesOf(incId).some((e) => (e.text ?? '').includes('Existing known issue')),
        false,
        'ready 首次同步只建立基準,不把既有問題重複寫入時間軸',
      );

      nowMs += 601_000;
      kiSnap = {
        ...kiSnap,
        fetchedAt: new Date(nowMs).toISOString(),
        issues: [
          ...kiSnap.issues,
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
      assert.equal(ref2.statusCode, 202);
      await pendingRefresh;
      const incEntriesAfterKi = incStore.entriesOf(incId);
      assert.ok(incEntriesAfterKi.some((e) => e.by.emp === 'system' && (e.text ?? '').includes('USB printer')));

      // 10. 歷程(B8: 儲存+建單只寫 1 筆,共 auto-observing + obsWithInc + paused = 3 筆)、明細與匯出 CSV、404、OpenAPI x-timeout-ms(!316 S3)
      const histRes = await t.call({ url: '/v1/kbs/KB5135566/history' });
      assert.equal(histRes.statusCode, 200);
      const histItems = histRes.json().items as KbStatusHistoryRecord[];
      assert.equal(histItems.length, 3, 'B8: 一次儲存+建單應只寫一筆歷程');
      assert.equal(histItems[1]?.incidentId, incId, 'B8: 建單當次歷程應直接帶有事件單號');
      assert.equal(histItems[1]?.toStatus, 'observing');
      const detailRes = await t.call({ url: '/v1/kbs/KB5135566' });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json().knownIssueCount, 2);
      const notFound = await t.call({ url: '/v1/kbs/KB9999999' });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json().code, 'NETOPS_KB_NOT_FOUND');

      const openapiRes = await t.call({ url: '/openapi.json' });
      const statusPutOp = openapiRes.json().paths['/v1/kbs/{kb}/status']?.put;
      assert.equal(statusPutOp?.['x-timeout-ms'], 60000);

      const csvRes = await t.call({ url: '/v1/kbs/export' });
      assert.equal(csvRes.statusCode, 200);
      assert.match(String(csvRes.headers['content-type']), /text\/csv/);
      assert.ok(csvRes.body.includes('KB5135566'));

      // 11. !316 M2:MSRC 連不到時:手動重抓仍立即回 202 並啟動冷卻(失敗亦照樣計時),GET /v1/kbs 沿用舊資料 + 標示 lastError
      nowMs += 601_000;
      msrcFail = true;
      const refFail = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refFail.statusCode, 202);
      await pendingRefresh;
      const refFailCool = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refFailCool.statusCode, 429, '背景抓取失敗後冷卻仍須生效');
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

  it('!316 S5 / S9 / S11:409 競態不建孤兒單、views 快取與單筆 detail/history 不掃全表、既有過期 until 未變動放行', async () => {
    let nowMs = Date.parse('2026-12-14T02:00:00Z');
    const baseStore = createMemoryKbStore();
    let listItemsCalls = 0;
    let forceNextSetStatusConflict = false;
    const kbStore: KbCatalogStore = {
      ...baseStore,
      async listItems() {
        listItemsCalls++;
        return baseStore.listItems();
      },
      async setStatus(input) {
        if (forceNextSetStatusConflict) {
          forceNextSetStatusConflict = false;
          throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', '併發樂觀鎖衝突');
        }
        return baseStore.setStatus(input);
      },
    };
    await baseStore.upsertItems([
      {
        kb: 'KB5135566',
        title: '2026-Dec 累積更新 KB5135566',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 1,
        cves: [],
        maxSeverity: 'important',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Dec',
        updatedAt: new Date(nowMs),
      },
    ]);
    // 預先建立一筆已過期 until = 2026-12-01 的狀態
    const initial = await baseStore.setStatus({
      kb: 'KB5135566',
      expectedVersion: null,
      status: 'paused',
      reason: '先前暫緩',
      until: '2026-12-01',
      incidentId: null,
      actor: { emp: 'S112009', name: '測試' },
      at: new Date(nowMs),
    });

    const incStore = createMemoryIncidentStore();
    const t = await createTestApp({
      endpoints: {
        source: {
          async snapshot() {
            return { computers: [], lastHotfix: new Map(), installedHotfixes: new Map(), logs: [], people: [] };
          },
          async detail() {
            return { disks: [], hotfixes: [], logs: [] };
          },
        },
        warm: false,
        now: () => nowMs,
      },
      incidentStore: incStore,
      kbCatalog: { store: kbStore, msrc: null, schedule: false, now: () => nowMs },
    });

    try {
      // MSRC 未啟用時手動重抓回 424
      const disabledRef = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(disabledRef.statusCode, 424);
      assert.equal(disabledRef.json().code, 'NETOPS_KB_CATALOG_UNAVAILABLE');

      // S9:冷快取時呼叫 history / detail 不得呼叫 listItems() 建整個資料集
      const h = await t.call({ url: '/v1/kbs/KB5135566/history' });
      assert.equal(h.statusCode, 200);
      const d = await t.call({ url: '/v1/kbs/KB5135566' });
      assert.equal(d.statusCode, 200);
      assert.equal(listItemsCalls, 0, 'detail 與 history 不應掃描整個 kb_item 資料集');

      // S9:list 連呼兩次命中快取,listItems 只呼叫 1 次
      const l1 = await t.call({ url: '/v1/kbs' });
      const l2 = await t.call({ url: '/v1/kbs' });
      assert.equal(l1.statusCode, 200);
      assert.equal(l2.statusCode, 200);
      assert.equal(listItemsCalls, 1, '相同快照版本時 list 應命中快取');

      // S5:setStatus 發生併發 409 時不得建立孤兒事件單
      forceNextSetStatusConflict = true;
      const conflictRes = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: {
          status: 'observing',
          version: initial.status.version,
          reason: '嘗試觀察',
          until: '2026-12-01',
          createIncident: true,
        },
      });
      assert.equal(conflictRes.statusCode, 409);
      assert.equal((await incStore.list({ page: 1, pageSize: 50 })).total, 0, '409 時不得留下孤兒事件單');

      // S11:既有過期 until (2026-12-01) 未變動時修改 reason 應放行(200);改成另一個過去日期應回 400
      const keepExpired = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: {
          status: 'paused',
          version: initial.status.version,
          reason: '補充說明但沿用原 until',
          until: '2026-12-01',
        },
      });
      assert.equal(keepExpired.statusCode, 200);

      const newPastUntil = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5135566/status',
        payload: {
          status: 'paused',
          version: keepExpired.json().companyStatus.version,
          reason: '改新過去日期應拒絕',
          until: '2026-12-10',
        },
      });
      assert.equal(newPastUntil.statusCode, 400);
      assert.equal(newPastUntil.json().code, 'VALIDATION_FAILED');
    } finally {
      await t.close();
    }
  });

  it('B1 / B5 / B6 / B8: 舊 kb_item 同步改正月份、Hotpatch 排除需要未裝與自動觀察中、冷卻秒數回報、暫緩轉觀察+建單僅寫單筆歷程', async () => {
    let nowMs = Date.parse('2026-12-14T02:00:00Z');
    const kbStore = createMemoryKbStore();
    const incStore = createMemoryIncidentStore();

    // B1: 模擬 DB 已有舊版錯誤寫入的 2026-Dec 紀錄
    await kbStore.upsertItems([
      {
        kb: 'KB5122876',
        title: '2026-Dec 累積安全性更新 KB5122876（錯誤月份）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 15,
        cves: [],
        maxSeverity: 'important',
        infoUrl: null,
        source: 'msrc',
        releaseId: '2026-Dec',
        updatedAt: new Date(nowMs - 86_400_000),
      },
    ]);

    const msrcItems: MsrcKbItem[] = [
      {
        kb: 'KB5122876',
        title: '2026-Sep 累積安全性更新 KB5122876（Windows 11 24H2）',
        category: 'os-quality',
        isLcu: true,
        publishedAt: '2026-09-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 616,
        cves: [],
        maxSeverity: 'critical',
        infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5122876',
        releaseId: '2026-Sep',
      },
      {
        kb: 'KB5143587',
        title: '2026-Dec Hotpatch 安全性更新 KB5143587（Windows 11 24H2）',
        category: 'hotpatch',
        isLcu: false,
        publishedAt: '2026-12-08',
        products: ['Windows 11 Version 24H2 for x64-based Systems'],
        supersedes: [],
        supersededBy: [],
        cveCount: 10,
        cves: [],
        maxSeverity: 'important',
        infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5143587',
        releaseId: '2026-Dec',
      },
    ];

    let pendingRefresh: Promise<unknown> = Promise.resolve();
    let msrcSnap: MsrcCatalogSnapshot = {
      state: 'ready',
      fetchedAt: new Date(nowMs).toISOString(),
      lastError: null,
      lastErrorAt: null,
      releasesTotal: 2,
      releasesOk: 2,
      releaseIds: ['2026-Dec', '2026-Sep'],
      skipped: 0,
      items: msrcItems,
    };
    const msrcFactory = (onSynced: () => Promise<void>): MsrcCatalogProvider => ({
      getSnapshot: () => msrcSnap,
      async refresh() {
        const task = (async () => {
          await onSynced();
          return msrcSnap;
        })();
        pendingRefresh = task;
        return task;
      },
      start() {},
      stop() {},
    });

    const smartitSource: SmartItEndpointSource = {
      async snapshot() {
        return {
          computers: [
            sampleComputer({ serial: 'pc-1', computerName: 'IT-01', os: 'Windows 11 Pro', osDisplayVersion: '24H2', osBuild: '26100.2605' }),
          ],
          lastHotfix: new Map(),
          installedHotfixes: new Map(),
          logs: [],
          people: [],
        };
      },
      async detail() {
        return { disks: [], hotfixes: [], logs: [] };
      },
    };

    const t = await createTestApp({
      endpoints: { source: smartitSource, warm: false, now: () => nowMs },
      incidentStore: incStore,
      kbCatalog: { store: kbStore, msrcFactory, schedule: false, cooldownSec: 600, now: () => nowMs },
    });

    try {
      // B6: 觸發前冷卻剩餘 0 秒
      const beforeList = await t.call({ url: '/v1/kbs' });
      assert.equal(beforeList.json().sources.msrc.cooldownRemainingSec, 0);

      // 觸發同步
      const refRes = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(refRes.statusCode, 202);
      await pendingRefresh;

      // B6: 觸發後冷卻剩餘 > 0,過 600 秒後歸零
      nowMs += 30_000;
      const coolingList = await t.call({ url: '/v1/kbs' });
      assert.equal(coolingList.json().sources.msrc.cooldownRemainingSec, 570);

      // B1: 舊 kb_item 已被改正為 2026-Sep / 2026-09-08
      const fixedItem = await kbStore.getItem('KB5122876');
      assert.ok(fixedItem);
      assert.equal(fixedItem.publishedAt, '2026-09-08');
      assert.equal(fixedItem.releaseId, '2026-Sep');
      assert.match(fixedItem.title, /^2026-Sep\b/);

      // B5: Hotpatch 仍出現在清單、標示 hotpatch、不算任何電腦需要未裝、首次同步不自動進觀察中
      const items = coolingList.json().items as { kb: string; category: string; isLcu: boolean; neededCount: number | null; companyStatus: { status: string; version: string } }[];
      const hp = items.find((x) => x.kb === 'KB5143587');
      assert.ok(hp);
      assert.equal(hp.category, 'hotpatch');
      assert.equal(hp.isLcu, false);
      assert.equal(hp.neededCount, null, 'Hotpatch 不算任何電腦的需要未裝');
      assert.equal(hp.companyStatus.status, 'new', 'Hotpatch 首次同步不自動進觀察中');

      const hpFilter = await t.call({ url: '/v1/kbs?category=hotpatch' });
      assert.equal(hpFilter.statusCode, 200);
      assert.equal(hpFilter.json().total, 1);

      const hpNeeded = await t.call({ url: '/v1/kbs/KB5143587/endpoints?state=needed' });
      assert.equal(hpNeeded.statusCode, 200);
      assert.equal(hpNeeded.json().total, 0);

      // B8: 先暫緩,再從「暫緩 → 觀察中 + 建事件單」,應只新增 1 筆歷程(fromStatus=paused, toStatus=observing, 帶 incidentId)
      const sepKb = items.find((x) => x.kb === 'KB5122876')!;
      const p1 = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5122876/status',
        payload: { status: 'paused', version: sepKb.companyStatus.version, reason: '先暫緩' },
      });
      assert.equal(p1.statusCode, 200);
      const histBefore = (await t.call({ url: '/v1/kbs/KB5122876/history' })).json().items as KbStatusHistoryRecord[];
      const p2 = await t.call({
        method: 'PUT',
        url: '/v1/kbs/KB5122876/status',
        payload: { status: 'observing', version: p1.json().companyStatus.version, reason: '開始觀察並建單', createIncident: true },
      });
      assert.equal(p2.statusCode, 200);
      const createdInc = p2.json().createdIncidentId as string;
      assert.ok(createdInc);
      const histAfter = (await t.call({ url: '/v1/kbs/KB5122876/history' })).json().items as KbStatusHistoryRecord[];
      assert.equal(histAfter.length, histBefore.length + 1, '一次儲存+建單只能新增 1 筆歷程');
      assert.equal(histAfter[0]?.fromStatus, 'paused');
      assert.equal(histAfter[0]?.toStatus, 'observing');
      assert.equal(histAfter[0]?.incidentId, createdInc);
      assert.equal(histAfter[0]?.reason, '開始觀察並建單');

      // M1(MR !319 審查):模擬 4 個月視窗滾動至 2027-Jan(2026-Sep 掉出視窗,只剩 2026-Dec + 2027-Jan,且 12 月仍提及 KB5122876)
      nowMs += 601_000;
      msrcSnap = {
        state: 'ready',
        fetchedAt: new Date(nowMs).toISOString(),
        lastError: null,
        lastErrorAt: null,
        releasesTotal: 2,
        releasesOk: 2,
        releaseIds: ['2027-Jan', '2026-Dec'],
        skipped: 0,
        items: [
          {
            kb: 'KB5122876',
            title: '2026-Dec 累積安全性更新 KB5122876（視窗滾動後僅剩 12 月）',
            category: 'os-quality',
            isLcu: true,
            publishedAt: '2026-12-08',
            products: ['Windows 11 Version 24H2 for x64-based Systems'],
            supersedes: [],
            supersededBy: [],
            cveCount: 15,
            cves: [],
            maxSeverity: 'important',
            infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5122876',
            releaseId: '2026-Dec',
          },
          {
            kb: 'KB5150001',
            title: '2027-Jan 累積安全性更新 KB5150001（Windows 11 24H2）',
            category: 'os-quality',
            isLcu: true,
            publishedAt: '2027-01-12',
            products: ['Windows 11 Version 24H2 for x64-based Systems'],
            supersedes: [],
            supersededBy: [],
            cveCount: 30,
            cves: [],
            maxSeverity: 'critical',
            infoUrl: 'https://catalog.update.microsoft.com/v7/site/Search.aspx?q=KB5150001',
            releaseId: '2027-Jan',
          },
        ],
      };
      const rollRef = await t.call({ method: 'POST', url: '/v1/kb-catalog-refreshes' });
      assert.equal(rollRef.statusCode, 202);
      await pendingRefresh;

      // DB、清單 API 與明細 API 皆須維持 2026-Sep / 2026-09-08(不因 9 月掉出視窗而被覆寫回 12 月)
      const afterRollDb = await kbStore.getItem('KB5122876');
      assert.ok(afterRollDb);
      assert.equal(afterRollDb.publishedAt, '2026-09-08');
      assert.equal(afterRollDb.releaseId, '2026-Sep');
      assert.match(afterRollDb.title, /^2026-Sep\b/);

      const afterRollList = await t.call({ url: '/v1/kbs?q=KB5122876' });
      const rolledItem = afterRollList.json().items.find((x: { kb: string }) => x.kb === 'KB5122876');
      assert.ok(rolledItem);
      assert.equal(rolledItem.publishedAt, '2026-09-08');
      assert.equal(rolledItem.releaseId, '2026-Sep');
      assert.match(rolledItem.title, /^2026-Sep\b/);

      const afterRollDetail = await t.call({ url: '/v1/kbs/KB5122876' });
      assert.equal(afterRollDetail.json().publishedAt, '2026-09-08');
      assert.equal(afterRollDetail.json().releaseId, '2026-Sep');
      assert.match(afterRollDetail.json().title, /^2026-Sep\b/);
    } finally {
      await t.close();
    }
  });

  it('deploy/gateway-rbac.yaml 正確登記與綁定 netops.kb-catalog.{read,write} 且僅授予 netops-admin(!316 S6/S7)', () => {
    const yaml = fs.readFileSync(path.resolve('../deploy/gateway-rbac.yaml'), 'utf8');
    assert.match(yaml, /-\s*\{\s*code:\s*netops\.kb-catalog\.read,\s*name:/);
    assert.match(yaml, /-\s*\{\s*code:\s*netops\.kb-catalog\.write,\s*name:/);
    assert.match(yaml, /code:\s*netops\.winupdate-page\.read[^\n]*includes:\s*\[netops\.endpoint\.read,\s*netops\.kb-catalog\.read\]/);
    assert.match(
      yaml,
      /code:\s*netops\.winupdate-kb\.mark[^\n]*includes:\s*\[netops\.kb-catalog\.write,\s*netops\.kb-catalog\.read,\s*netops\.endpoint\.read\]/,
    );
    const viewerSection = yaml.split('- code: netops-viewer')[1] ?? '';
    assert.equal(viewerSection.includes('winupdate-kb'), false, 'netops-viewer 不得擁有 KB 標記權限');
    assert.equal(viewerSection.includes('kb-catalog'), false, 'netops-viewer 不得擁有 KB 目錄權限');
  });
});
