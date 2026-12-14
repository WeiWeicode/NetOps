/**
 * Windows 更新 KB 目錄與標記服務(KB-1b;docs/WINUPDATE-KB-PLAN.md §3、§6.1、§6.2、§9、§11 Q9/Q11):
 *   - 資料來源:SmartIT(唯讀、重用 EndpointService 15 分鐘快取)、MSRC CVRF v3.0(公開唯讀)、Windows Release Health(既有)
 *   - 持久化:SQL Server netops.kb_item / kb_status / kb_status_history(一律經 infra/db/kb-catalog.ts 具名函式)
 *   - 不含 WSUS 與派送功能(需求方 2026-12-11 決定)
 *   - 連不到 MSRC 時沿用上一次快取 / DB 資料並標示資料日期,不回 5xx;手動重抓冷卻 10 分鐘(429)
 *   - 個資規範:日誌不印電腦使用者姓名
 */
import { AppError } from '../../errors.js';
import {
  KB_STATUSES,
  type KbActor,
  type KbCatalogStore,
  type KbCompanyStatus,
  type KbItemRecord,
  type KbSeverity,
  type KbStatusHistoryRecord,
  type KbStatusRecord,
} from '../../infra/db/kb-catalog.js';
import type { KnownIssuesProvider } from '../../infra/ms-release-health.js';
import type { MsrcCatalogProvider, MsrcCatalogSnapshot } from '../../infra/ms-update-catalog.js';
import type { IncidentSeverity } from '../incident/sources.js';
import type { IncidentService } from '../incident/service.js';
import {
  buildKbCatalogCsv,
  buildLegacyUnsupportedBlock,
  buildSupersededClosure,
  computeKbCatalogItem,
  evaluateEndpointKbState,
  filterAndSortKbCatalog,
  KB_STATUS_LABEL,
  mergeCatalogSources,
  normalizeKbCode,
  type KbCatalogItemView,
  type KbCatalogListQuery,
  type KbEndpointListItem,
  type KbKnownIssueRef,
  type LegacyUnsupportedBlock,
} from './kb-catalog.js';
import type { EndpointService, SmartItKbInventorySnapshot } from './service.js';
import { taipeiDay, toDay } from './winupdate.js';

export interface KbCatalogSummary {
  totalKbs: number;
  newThisMonth: number;
  observing: number;
  approved: number;
  paused: number;
  recalled: number;
  withKnownIssues: number;
  win7UnsupportedCount: number;
}

export interface KbCatalogSourcesMeta {
  estimationNote: string;
  msrc: {
    state: MsrcCatalogSnapshot['state'];
    fetchedAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    releaseIds: string[];
    releasesOk: number;
    releasesTotal: number;
    /** B6: 手動更新目錄剩餘冷卻秒數(0 表示目前可更新) */
    cooldownRemainingSec: number;
  };
  smartit: {
    available: boolean;
    reason: SmartItKbInventorySnapshot['reason'];
    generatedAt: string | null;
    notice: string | null;
  };
  knownIssues: {
    state: 'ready' | 'empty' | 'error' | 'disabled';
    fetchedAt: string | null;
    lastError: string | null;
  };
}

export interface KbCatalogListResult {
  summary: KbCatalogSummary;
  items: KbCatalogItemView[];
  total: number;
  page: number;
  pageSize: number;
  legacyUnsupported: LegacyUnsupportedBlock;
  sources: KbCatalogSourcesMeta;
}

export interface KbCatalogDetailResult extends KbCatalogItemView {
  history: KbStatusHistoryRecord[];
  sources: KbCatalogSourcesMeta;
}

export interface KbEndpointsQuery {
  state?: '' | 'installed' | 'needed' | 'failed';
  product?: string;
  version?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface KbEndpointsResult {
  kb: string;
  estimationNote: string;
  smartitAvailable: boolean;
  smartitNotice: string | null;
  items: KbEndpointListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface UpdateKbStatusBody {
  status: KbCompanyStatus;
  version?: string | null;
  reason?: string | null;
  until?: string | null;
  incidentId?: string | null;
  createIncident?: boolean;
}

export interface UpdateKbStatusResult {
  kb: string;
  companyStatus: KbCatalogItemView['companyStatus'];
  createdIncidentId: string | null;
}

export interface RefreshKbCatalogResult {
  accepted: true;
  startedAt: string;
  retryAfter: number;
}

export interface KbCatalogService {
  list(q: KbCatalogListQuery): Promise<KbCatalogListResult>;
  exportCsv(q: Omit<KbCatalogListQuery, 'page' | 'pageSize'>): Promise<{ csv: string; filename: string; total: number }>;
  detail(kb: string): Promise<KbCatalogDetailResult>;
  endpoints(kb: string, q: KbEndpointsQuery): Promise<KbEndpointsResult>;
  history(kb: string, limit?: number): Promise<{ kb: string; items: KbStatusHistoryRecord[] }>;
  updateStatus(kb: string, body: UpdateKbStatusBody, actor: KbActor): Promise<UpdateKbStatusResult>;
  refresh(actor: KbActor): Promise<RefreshKbCatalogResult>;
  /** 同步 MSRC + SmartIT 至 DB、執行 Q11 新 LCU 自動觀察中與已知問題事件單自動時間軸 */
  syncCatalog(): Promise<{ upserted: number; autoObservingCount: number; knownIssueNotes: number }>;
  start(): void;
  stop(): void;
}

export interface KbCatalogServiceDeps {
  kbStore: KbCatalogStore | null;
  msrc: MsrcCatalogProvider | null;
  endpoints: Pick<EndpointService, 'kbInventory'>;
  knownIssues?: KnownIssuesProvider | null;
  incidents?: IncidentService | null;
  cooldownSec?: number;
  now?: () => number;
  log?: { info(obj: unknown, msg: string): void; warn(obj: unknown, msg: string): void };
}

const INCIDENT_ID_RE = /^INC-\d{4}-\d{4,}$/i;
const REASON_MAX = 500;
const ESTIMATION_NOTE = '依 SmartIT 安裝紀錄推算（WSUS 暫未納管；推算需要未裝僅針對 MSRC 標示適用產品計算）';
const SYSTEM_ACTOR: KbActor = { emp: 'system', name: '系統自動' };

function severityToIncidentSeverity(sev: KbSeverity | null): IncidentSeverity {
  if (sev === 'critical') return 'critical';
  if (sev === 'important') return 'high';
  if (sev === 'moderate') return 'medium';
  return 'low';
}

export function createKbCatalogService(deps: KbCatalogServiceDeps): KbCatalogService {
  const { kbStore, msrc, endpoints, knownIssues, incidents, log } = deps;
  const cooldownMs = Math.max(10, deps.cooldownSec ?? 600) * 1000;
  const now = deps.now ?? Date.now;

  let lastManualRefreshMs = 0;
  let knownIssueSeeded = false;
  const seenKbIssues = new Set<string>();
  let statusEpoch = 0;

  interface CachedDataset {
    key: string;
    views: KbCatalogItemView[];
    byKb: Map<string, KbCatalogItemView>;
    supersededClosure: Map<string, Set<string>>;
    legacyUnsupported: LegacyUnsupportedBlock;
    inv: SmartItKbInventorySnapshot;
    sources: KbCatalogSourcesMeta;
    today: string;
  }
  let cachedDataset: CachedDataset | null = null;

  function buildCacheKey(
    today: string,
    inv: SmartItKbInventorySnapshot,
    msrcSnap: MsrcCatalogSnapshot,
    kiMeta: KbCatalogSourcesMeta['knownIssues'],
  ): string {
    return [
      today,
      inv.available ? '1' : '0',
      inv.generatedAt ?? '',
      String(inv.endpoints.length),
      msrcSnap.state,
      msrcSnap.fetchedAt ?? '',
      msrcSnap.lastErrorAt ?? '',
      String(msrcSnap.items.length),
      kiMeta.state,
      kiMeta.fetchedAt ?? '',
      String(statusEpoch),
    ].join('|');
  }

  function buildKnownIssuesByKb(): {
    meta: KbCatalogSourcesMeta['knownIssues'];
    byKb: Map<string, KbKnownIssueRef[]>;
  } {
    if (!knownIssues) {
      return { meta: { state: 'disabled', fetchedAt: null, lastError: null }, byKb: new Map() };
    }
    try {
      const snap = knownIssues.getSnapshot();
      const byKb = new Map<string, KbKnownIssueRef[]>();
      for (const issue of snap.issues ?? []) {
        const ref: KbKnownIssueRef = {
          id: issue.id,
          title: issue.title,
          status: issue.status,
          sourceUrl: issue.sourceUrl,
        };
        for (const kb of issue.kbs) {
          const key = kb.toUpperCase();
          const list = byKb.get(key);
          if (list) list.push(ref);
          else byKb.set(key, [ref]);
        }
      }
      return {
        meta: { state: snap.state, fetchedAt: snap.fetchedAt, lastError: snap.lastError },
        byKb,
      };
    } catch {
      return {
        meta: { state: 'error', fetchedAt: null, lastError: '微軟已知問題資料異常' },
        byKb: new Map(),
      };
    }
  }

  function safeMsrcSnapshot(): MsrcCatalogSnapshot {
    if (!msrc) {
      return {
        state: 'disabled',
        fetchedAt: null,
        lastError: null,
        lastErrorAt: null,
        releasesTotal: 0,
        releasesOk: 0,
        releaseIds: [],
        skipped: 0,
        items: [],
      };
    }
    try {
      return msrc.getSnapshot();
    } catch {
      return {
        state: 'error',
        fetchedAt: null,
        lastError: 'MSRC 快取讀取異常',
        lastErrorAt: new Date(now()).toISOString(),
        releasesTotal: 0,
        releasesOk: 0,
        releaseIds: [],
        skipped: 0,
        items: [],
      };
    }
  }

  function getCooldownRemainingSec(): number {
    if (lastManualRefreshMs <= 0) return 0;
    const wait = cooldownMs - (now() - lastManualRefreshMs);
    return wait > 0 ? Math.ceil(wait / 1000) : 0;
  }

  function withFreshCooldown(sources: KbCatalogSourcesMeta): KbCatalogSourcesMeta {
    return {
      ...sources,
      msrc: {
        ...sources.msrc,
        cooldownRemainingSec: getCooldownRemainingSec(),
      },
    };
  }

  function buildSourcesMeta(
    msrcSnap: MsrcCatalogSnapshot,
    inv: SmartItKbInventorySnapshot,
    kiMeta: KbCatalogSourcesMeta['knownIssues'],
  ): KbCatalogSourcesMeta {
    return {
      estimationNote: ESTIMATION_NOTE,
      msrc: {
        state: msrcSnap.state,
        fetchedAt: msrcSnap.fetchedAt,
        lastError: msrcSnap.lastError,
        lastErrorAt: msrcSnap.lastErrorAt,
        releaseIds: msrcSnap.releaseIds,
        releasesOk: msrcSnap.releasesOk,
        releasesTotal: msrcSnap.releasesTotal,
        cooldownRemainingSec: getCooldownRemainingSec(),
      },
      smartit: {
        available: inv.available,
        reason: inv.reason,
        generatedAt: inv.generatedAt,
        notice: inv.notice,
      },
      knownIssues: kiMeta,
    };
  }

  async function appendIncidentKnownIssues(
    byKb: Map<string, KbKnownIssueRef[]>,
    statusMap: Map<string, KbStatusRecord>,
    kiState: KbCatalogSourcesMeta['knownIssues']['state'],
  ): Promise<number> {
    // 審查 !316 S8:只在 Release Health snapshot state === 'ready' 時建立基準與偵測新增,避免未就緒時把空集合當基準
    if (kiState !== 'ready') return 0;

    // 首次同步只建立基準集合,避免服務重啟就把既有歷史問題重複寫進事件單時間軸
    if (!knownIssueSeeded) {
      for (const [kb, issues] of byKb) {
        for (const issue of issues) seenKbIssues.add(`${kb}|${issue.id}`);
      }
      knownIssueSeeded = true;
      return 0;
    }
    if (!incidents) return 0;

    let added = 0;
    for (const [kb, issues] of byKb) {
      const fresh: KbKnownIssueRef[] = [];
      for (const issue of issues) {
        const key = `${kb}|${issue.id}`;
        if (!seenKbIssues.has(key)) {
          seenKbIssues.add(key);
          fresh.push(issue);
        }
      }
      if (!fresh.length) continue;

      const targetCodes = new Set<string>();
      const linked = statusMap.get(kb)?.incidentId;
      if (linked) targetCodes.add(linked);
      try {
        const open = await incidents.openByKey('kb', kb);
        for (const inc of open.items) targetCodes.add(inc.id);
      } catch {
        // 查詢事件單失敗不中斷同步
      }

      for (const code of targetCodes) {
        for (const issue of fresh) {
          try {
            await incidents.addEntry(SYSTEM_ACTOR, code, {
              type: 'note',
              text: `[微軟已知問題新增] ${kb}：${issue.title}（狀態：${issue.status}）`,
            });
            added++;
          } catch (err) {
            log?.warn({ kb, incidentId: code, err: (err as Error).name }, '微軟已知問題自動寫入事件單時間軸失敗');
          }
        }
      }
    }
    return added;
  }

  async function syncCatalog(): Promise<{ upserted: number; autoObservingCount: number; knownIssueNotes: number }> {
    const msrcSnap = safeMsrcSnapshot();
    const inv = await endpoints.kbInventory();
    const { meta: kiMeta, byKb } = buildKnownIssuesByKb();
    const nowDate = new Date(now());

    if (!kbStore) {
      const knownIssueNotes = await appendIncidentKnownIssues(byKb, new Map(), kiMeta.state);
      statusEpoch++;
      return { upserted: 0, autoObservingCount: 0, knownIssueNotes };
    }

    const existingItems = await kbStore.listItems();
    const existingStatuses = await kbStore.listStatuses();
    const statusMap = new Map(existingStatuses.map((s) => [s.kb, s]));

    const toUpsert = mergeCatalogSources(msrcSnap.items, inv.observedKbs, existingItems, nowDate);
    let upserted = 0;
    if (toUpsert.length > 0) {
      const res = await kbStore.upsertItems(toUpsert);
      upserted = res.upserted;
    }

    // Q11: 新發布累積更新(LCU)自動進「觀察中」;Hotpatch(B5)與非 LCU MSRC 新 KB 自動建立「新發布」
    let autoObservingCount = 0;
    for (const item of msrcSnap.items) {
      if (statusMap.has(item.kb)) continue;
      const isAutoObserving = item.isLcu && item.category !== 'hotpatch';
      const targetStatus: KbCompanyStatus = isAutoObserving ? 'observing' : 'new';
      const reason = isAutoObserving ? '新發布累積更新自動進入觀察中（Q11）' : 'MSRC 同步自動建立';
      const auto = await kbStore.ensureAutoStatus({
        kb: item.kb,
        status: targetStatus,
        reason,
        at: nowDate,
        meta: { auto: true, isLcu: item.isLcu, category: item.category, releaseId: item.releaseId },
      });
      statusMap.set(item.kb, auto.status);
      if (auto.created && targetStatus === 'observing') autoObservingCount++;
    }

    statusEpoch++;
    const knownIssueNotes = await appendIncidentKnownIssues(byKb, statusMap, kiMeta.state);
    log?.info({ upserted, autoObservingCount, knownIssueNotes }, 'KB 目錄同步完成');
    return { upserted, autoObservingCount, knownIssueNotes };
  }

  async function loadMergedDataset(): Promise<CachedDataset> {
    const today = taipeiDay(now());
    const nowIso = new Date(now()).toISOString();
    const msrcSnap = safeMsrcSnapshot();
    const inv = await endpoints.kbInventory();
    const { meta: kiMeta, byKb: kiByKb } = buildKnownIssuesByKb();
    const key = buildCacheKey(today, inv, msrcSnap, kiMeta);

    // 審查 !316 S9:依 SmartIT generatedAt、MSRC fetchedAt、Release Health fetchedAt 與狀態版本快取 views
    if (cachedDataset && cachedDataset.key === key) {
      return cachedDataset;
    }

    let items: KbItemRecord[];
    let statusMap: Map<string, KbStatusRecord>;

    if (kbStore) {
      const [dbItems, dbStatuses] = await Promise.all([kbStore.listItems(), kbStore.listStatuses()]);
      statusMap = new Map(dbStatuses.map((s) => [s.kb, s]));
      // 將 DB 與記憶體內尚未落地的 MSRC / SmartIT 項目合併呈現(只讀路徑不額外寫 DB,避免 GET 產生副作用)
      const mergedInputs = mergeCatalogSources(msrcSnap.items, inv.observedKbs, dbItems, new Date(now()));
      const mergedMap = new Map<string, KbItemRecord>(dbItems.map((x) => [x.kb, x]));
      for (const m of mergedInputs) {
        mergedMap.set(m.kb, {
          kb: m.kb,
          title: m.title,
          category: m.category,
          isLcu: m.isLcu,
          publishedAt: m.publishedAt,
          products: m.products,
          supersedes: m.supersedes,
          supersededBy: m.supersededBy,
          cveCount: m.cveCount,
          cves: m.cves,
          maxSeverity: m.maxSeverity,
          infoUrl: m.infoUrl,
          source: m.source,
          releaseId: m.releaseId,
          updatedAt: m.updatedAt.toISOString(),
        });
      }
      items = [...mergedMap.values()];
    } else {
      statusMap = new Map();
      const mergedInputs = mergeCatalogSources(msrcSnap.items, inv.observedKbs, [], new Date(now()));
      items = mergedInputs.map((m) => ({
        kb: m.kb,
        title: m.title,
        category: m.category,
        isLcu: m.isLcu,
        publishedAt: m.publishedAt,
        products: m.products,
        supersedes: m.supersedes,
        supersededBy: m.supersededBy,
        cveCount: m.cveCount,
        cves: m.cves,
        maxSeverity: m.maxSeverity,
        infoUrl: m.infoUrl,
        source: m.source,
        releaseId: m.releaseId,
        updatedAt: nowIso,
      }));
    }

    // 審查 !316 M1:整批先算一次取代關係傳遞閉包,供清單、明細與電腦分布共用
    const supersededClosure = buildSupersededClosure(items);
    const views = items.map((item) => {
      const status = statusMap.get(item.kb) ?? null;
      return computeKbCatalogItem(
        item,
        status,
        inv.endpoints,
        inv.available,
        kiByKb.get(item.kb) ?? [],
        today,
        supersededClosure.get(item.kb),
      );
    });
    const byKb = new Map(views.map((v) => [v.kb, v]));
    const legacyUnsupported = buildLegacyUnsupportedBlock(inv.endpoints);
    const sources = buildSourcesMeta(msrcSnap, inv, kiMeta);
    cachedDataset = { key, views, byKb, supersededClosure, legacyUnsupported, inv, sources, today };
    return cachedDataset;
  }

  /** 審查 !316 S9:單一 KB 的傳遞取代閉包查詢(不重建整個資料集) */
  async function resolveSingleKbSupersededClosure(
    item: Pick<KbItemRecord, 'kb' | 'supersededBy'>,
    msrcSnap: MsrcCatalogSnapshot,
  ): Promise<Set<string>> {
    const msrcByKb = new Map(msrcSnap.items.map((x) => [x.kb, x]));
    const acc = new Set<string>();
    const visited = new Set<string>([item.kb]);
    let frontier = [...item.supersededBy];
    let depth = 0;
    while (frontier.length > 0 && depth < 24) {
      const next: string[] = [];
      for (const newer of frontier) {
        if (visited.has(newer)) continue;
        visited.add(newer);
        acc.add(newer);
        const fromMsrc = msrcByKb.get(newer)?.supersededBy ?? [];
        const fromDb = kbStore ? ((await kbStore.getItem(newer))?.supersededBy ?? []) : [];
        for (const up of [...fromMsrc, ...fromDb]) {
          if (!visited.has(up)) next.push(up);
        }
      }
      frontier = next;
      depth++;
    }
    return acc;
  }

  /** 審查 !316 S9:單一 KB 明細建構(快取未命中時只計算這支 KB,不掃描重建全部 views) */
  async function loadSingleKbView(kb: string): Promise<{
    view: KbCatalogItemView;
    sources: KbCatalogSourcesMeta;
    today: string;
    dbItem: KbItemRecord | null;
  } | null> {
    const today = taipeiDay(now());
    const nowDate = new Date(now());
    const msrcSnap = safeMsrcSnapshot();
    const inv = await endpoints.kbInventory();
    const { meta: kiMeta, byKb: kiByKb } = buildKnownIssuesByKb();
    const key = buildCacheKey(today, inv, msrcSnap, kiMeta);

    if (cachedDataset && cachedDataset.key === key) {
      const cached = cachedDataset.byKb.get(kb);
      if (!cached) return null;
      const dbItem = kbStore ? await kbStore.getItem(kb) : null;
      return { view: cached, sources: cachedDataset.sources, today, dbItem };
    }

    const dbItem = kbStore ? await kbStore.getItem(kb) : null;
    const msrcItem = msrcSnap.items.find((x) => x.kb === kb) ?? null;
    const obsItem = inv.observedKbs.find((x) => x.kb === kb) ?? null;
    if (!dbItem && !msrcItem && !obsItem) return null;

    const mergedInputs = mergeCatalogSources(
      msrcItem ? [msrcItem] : [],
      obsItem ? [obsItem] : [],
      dbItem ? [dbItem] : [],
      nowDate,
    );
    const merged = mergedInputs[0];
    const item: KbItemRecord = merged
      ? {
          kb: merged.kb,
          title: merged.title,
          category: merged.category,
          isLcu: merged.isLcu,
          publishedAt: merged.publishedAt,
          products: merged.products,
          supersedes: merged.supersedes,
          supersededBy: merged.supersededBy,
          cveCount: merged.cveCount,
          cves: merged.cves,
          maxSeverity: merged.maxSeverity,
          infoUrl: merged.infoUrl,
          source: merged.source,
          releaseId: merged.releaseId,
          updatedAt: merged.updatedAt.toISOString(),
        }
      : dbItem!;

    const [status, closure] = await Promise.all([
      kbStore ? kbStore.getStatus(kb) : Promise.resolve(null),
      resolveSingleKbSupersededClosure(item, msrcSnap),
    ]);
    const view = computeKbCatalogItem(item, status, inv.endpoints, inv.available, kiByKb.get(kb) ?? [], today, closure);
    const sources = buildSourcesMeta(msrcSnap, inv, kiMeta);
    return { view, sources, today, dbItem };
  }

  /** 審查 !316 S9:輕量檢查 KB 是否存在(供 history 使用,不建立整個資料集) */
  async function kbExistsLight(kb: string): Promise<boolean> {
    if (cachedDataset?.byKb.has(kb)) return true;
    if (kbStore && (await kbStore.getItem(kb))) return true;
    if (safeMsrcSnapshot().items.some((x) => x.kb === kb)) return true;
    const inv = await endpoints.kbInventory();
    return inv.observedKbs.some((x) => x.kb === kb);
  }

  return {
    async list(q) {
      const { views, legacyUnsupported, sources, today } = await loadMergedDataset();
      const thisMonth = today.slice(0, 7);

      const summary: KbCatalogSummary = {
        totalKbs: views.length,
        newThisMonth: views.filter((v) => v.publishedAt?.startsWith(thisMonth)).length,
        observing: views.filter((v) => v.companyStatus.status === 'observing').length,
        approved: views.filter((v) => v.companyStatus.status === 'approved').length,
        paused: views.filter((v) => v.companyStatus.status === 'paused').length,
        recalled: views.filter((v) => v.companyStatus.status === 'recalled').length,
        withKnownIssues: views.filter((v) => v.knownIssueCount > 0).length,
        win7UnsupportedCount: legacyUnsupported.count,
      };

      const filtered = filterAndSortKbCatalog(views, q);
      const pageSize = Math.min(Math.max(Math.trunc(Number(q.pageSize)) || 50, 1), 100);
      const page = Math.max(Math.trunc(Number(q.page)) || 1, 1);
      const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

      return {
        summary,
        items: paged,
        total: filtered.length,
        page,
        pageSize,
        legacyUnsupported,
        sources: withFreshCooldown(sources),
      };
    },

    async exportCsv(q) {
      const { views, today } = await loadMergedDataset();
      const filtered = filterAndSortKbCatalog(views, q);
      const csv = buildKbCatalogCsv(filtered);
      return {
        csv,
        filename: `kb-catalog-${today}.csv`,
        total: filtered.length,
      };
    },

    async detail(rawKb) {
      const kb = normalizeKbCode(rawKb);
      const found = await loadSingleKbView(kb);
      if (!found) throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到指定的 KB：${kb}`);
      const history = kbStore ? await kbStore.listHistory(kb, 50) : [];
      return { ...found.view, history, sources: withFreshCooldown(found.sources) };
    },

    async endpoints(rawKb, q) {
      const kb = normalizeKbCode(rawKb);
      const { byKb, supersededClosure, inv } = await loadMergedDataset();
      const item = byKb.get(kb);
      if (!item) throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到指定的 KB：${kb}`);
      const closure = supersededClosure.get(kb);

      const kw = String(q.q ?? '').trim().toLowerCase();
      const list: KbEndpointListItem[] = [];
      if (inv.available) {
        for (const ep of inv.endpoints) {
          const st = evaluateEndpointKbState(ep, item, closure);
          if (st === 'none') continue;
          if (q.state && st !== q.state) continue;
          if (q.product && ep.os.product !== q.product) continue;
          if (q.version) {
            if (q.version === '__none__') {
              if (ep.os.version !== null) continue;
            } else if (ep.os.version !== q.version) {
              continue;
            }
          }
          if (kw) {
            const hit =
              ep.computerName.toLowerCase().includes(kw) ||
              (ep.ip ?? '').toLowerCase().includes(kw) ||
              (ep.user.account ?? '').toLowerCase().includes(kw) ||
              (ep.user.name ?? '').toLowerCase().includes(kw) ||
              (ep.user.department ?? '').toLowerCase().includes(kw);
            if (!hit) continue;
          }
          list.push({
            id: ep.id,
            computerName: ep.computerName,
            ip: ep.ip,
            osProduct: ep.os.product,
            osVersion: ep.os.version,
            osFamily: ep.os.family,
            osBuild: ep.os.buildText,
            userAccount: ep.user.account,
            userName: ep.user.name,
            department: ep.user.department,
            agentOnline: ep.agent.online,
            agentLastCheckAt: ep.agent.lastCheckAt,
            state: st,
          });
        }
      }

      const STATE_ORDER = { failed: 0, needed: 1, installed: 2 } as const;
      list.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.computerName.localeCompare(b.computerName));
      const pageSize = Math.min(Math.max(Math.trunc(Number(q.pageSize)) || 50, 1), 100);
      const page = Math.max(Math.trunc(Number(q.page)) || 1, 1);

      return {
        kb,
        estimationNote: ESTIMATION_NOTE,
        smartitAvailable: inv.available,
        smartitNotice: inv.notice,
        items: list.slice((page - 1) * pageSize, page * pageSize),
        total: list.length,
        page,
        pageSize,
      };
    },

    async history(rawKb, limit = 200) {
      const kb = normalizeKbCode(rawKb);
      if (!(await kbExistsLight(kb))) throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到指定的 KB：${kb}`);
      const items = kbStore ? await kbStore.listHistory(kb, limit) : [];
      return { kb, items };
    },

    async updateStatus(rawKb, body, actor) {
      if (!kbStore) {
        throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線，無法儲存 KB 狀態');
      }
      const kb = normalizeKbCode(rawKb);
      if (!(KB_STATUSES as readonly string[]).includes(body.status)) {
        throw new AppError(400, 'VALIDATION_FAILED', `不支援的 KB 狀態：${String(body.status)}`);
      }
      const reason = typeof body.reason === 'string' ? body.reason.replace(/[\r\n\t]+/g, ' ').trim().slice(0, REASON_MAX) : '';
      if (body.status === 'paused' && !reason) {
        throw new AppError(400, 'VALIDATION_FAILED', '將 KB 設為「暫緩」時必須填寫原因');
      }
      const today = taipeiDay(now());
      const until = body.until ? String(body.until).trim() : null;
      if (until !== null && toDay(until) !== until) {
        throw new AppError(400, 'VALIDATION_FAILED', '有效日期格式須為 YYYY-MM-DD（且為有效日期）');
      }
      if (body.createIncident) {
        if (body.status !== 'observing') {
          throw new AppError(400, 'VALIDATION_FAILED', '僅在切換為「觀察中」時可勾選自動建立事件單');
        }
        if (!incidents) {
          throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', '事件單服務未啟用，無法自動建立事件單');
        }
      }

      const found = await loadSingleKbView(kb);
      if (!found) {
        throw new AppError(404, 'NETOPS_KB_NOT_FOUND', `找不到指定的 KB：${kb}`);
      }
      const { view, dbItem } = found;

      // 若該 KB 只在 SmartIT / MSRC 記憶體尚未落地 kb_item,先寫入 kb_item 再改狀態
      if (!dbItem) {
        await kbStore.upsertItems([
          {
            kb: view.kb,
            title: view.title,
            category: view.category,
            isLcu: view.isLcu,
            publishedAt: view.publishedAt,
            products: view.products,
            supersedes: view.supersedes,
            supersededBy: view.supersededBy,
            cveCount: view.cveCount,
            cves: view.cves,
            maxSeverity: view.maxSeverity,
            infoUrl: view.infoUrl,
            source: view.source,
            releaseId: view.releaseId,
            updatedAt: new Date(now()),
          },
        ]);
      }

      const currentDbStatus = await kbStore.getStatus(kb);
      // 審查 !316 S11:僅在 until 有變動時才檢查「不能早於今天」,避免既有過期 until 的資料修改其他欄位被擋
      if (until !== null && until !== (currentDbStatus?.until ?? null) && until < today) {
        throw new AppError(400, 'VALIDATION_FAILED', '有效日期不能早於今天');
      }

      const expectedVersion = body.version?.trim() ? body.version.trim() : null;
      // 提早檢查版本衝突
      if (currentDbStatus) {
        if (!expectedVersion || expectedVersion.toLowerCase() !== currentDbStatus.version.toLowerCase()) {
          throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', 'KB 狀態已被其他人更新，請重新整理後再試');
        }
      } else if (expectedVersion) {
        throw new AppError(409, 'NETOPS_KB_STATUS_VERSION_CONFLICT', 'KB 狀態版本不符，請重新整理後再試');
      }

      const explicitIncidentId = typeof body.incidentId === 'string' && body.incidentId.trim() ? body.incidentId.trim().toUpperCase() : null;
      const incidentId: string | null =
        body.incidentId === undefined ? (currentDbStatus?.incidentId ?? null) : explicitIncidentId;
      if (incidentId !== null && !INCIDENT_ID_RE.test(incidentId)) {
        throw new AppError(400, 'VALIDATION_FAILED', '事件單編號格式不正確（例 INC-2026-0001）');
      }
      // 審查 !316 S4:使用者傳入 incidentId 時,驗證該事件單存在且 key 包含此 KB
      if (explicitIncidentId !== null) {
        if (!incidents) {
          throw new AppError(400, 'VALIDATION_FAILED', '事件單服務未啟用，無法驗證關聯事件單');
        }
        let inc;
        try {
          inc = await incidents.get(explicitIncidentId);
        } catch (err) {
          if (err instanceof AppError && err.status === 404) {
            throw new AppError(400, 'VALIDATION_FAILED', `找不到指定的事件單：${explicitIncidentId}`);
          }
          throw err;
        }
        const hasKbKey = inc.keys.some((k) => k.type === 'kb' && k.value.toUpperCase() === kb);
        if (!hasKbKey) {
          throw new AppError(400, 'VALIDATION_FAILED', `事件單 ${explicitIncidentId} 未關聯此 KB（${kb}），無法綁定`);
        }
      }

      // 審查 !316 S5 + B8:先執行 setStatus 樂觀鎖更新成功(建單時第一段不寫歷程),建事件單後再回寫 incidentId 並寫入單筆完整歷程
      const at = new Date(now());
      const willCreateIncident = Boolean(body.createIncident && incidents);
      const firstWrite = await kbStore.setStatus({
        kb,
        expectedVersion,
        status: body.status,
        reason: reason || null,
        until,
        incidentId,
        actor,
        at,
        meta: null,
        recordHistory: !willCreateIncident,
      });
      let saved = firstWrite.status;
      const previousStatus = firstWrite.previousStatus;
      statusEpoch++;

      let createdIncidentId: string | null = null;
      if (willCreateIncident && incidents) {
        let created;
        try {
          created = await incidents.create(actor, {
            title: `[Windows 更新觀察] ${kb} ${view.title}`.slice(0, 100),
            severity: severityToIncidentSeverity(view.maxSeverity),
            category: 'other',
            keys: [{ type: 'kb', value: kb }],
            evidence: [
              {
                source: 'winupdate',
                kind: 'kb',
                summary: `開始觀察 ${kb}（已裝 ${view.installedCount} 台${view.neededCount !== null ? `、推算需要 ${view.neededCount} 台` : ''}）`,
                data: {
                  kb,
                  title: view.title,
                  category: view.category,
                  isLcu: view.isLcu,
                  publishedAt: view.publishedAt,
                  maxSeverity: view.maxSeverity,
                  cveCount: view.cveCount,
                  status: body.status,
                  reason: reason || null,
                  installedCount: view.installedCount,
                  neededCount: view.neededCount,
                  failedCount: view.failedCount,
                  knownIssueCount: view.knownIssueCount,
                },
                link: `/smartit/winupdate?tab=catalog&kb=${kb}`,
              },
            ],
            note: reason || `由 KB 目錄將 ${kb} 設為「觀察中」時自動建立事件單`,
          });
        } catch (incErr) {
          // 建事件單失敗時仍補寫一筆狀態異動歷程(不帶事件單號),確保歷程完整
          try {
            await kbStore.appendHistory({
              kb,
              fromStatus: previousStatus,
              toStatus: saved.status,
              reason: saved.reason,
              until: saved.until,
              incidentId: saved.incidentId,
              actor,
              at,
              meta: { createIncidentFailed: true },
            });
          } catch {
            // 忽略補寫歷程失敗,以原始錯誤為主
          }
          throw incErr;
        }
        createdIncidentId = created.id;
        try {
          const linked = await kbStore.setStatus({
            kb,
            expectedVersion: saved.version,
            status: saved.status,
            reason: saved.reason,
            until: saved.until,
            incidentId: created.id,
            actor,
            at,
            meta: { createdIncidentId: created.id },
            recordHistory: true,
            fromStatusOverride: previousStatus,
          });
          saved = linked.status;
          statusEpoch++;
        } catch (err) {
          log?.warn({ kb, incidentId: created.id, err: (err as Error).name }, '自動建立事件單後回寫 KB 關聯單號發生衝突');
          try {
            await kbStore.appendHistory({
              kb,
              fromStatus: previousStatus,
              toStatus: saved.status,
              reason: saved.reason,
              until: saved.until,
              incidentId: saved.incidentId,
              actor,
              at,
              meta: { createdIncidentId: created.id, linkConflict: true },
            });
          } catch {
            // 忽略補寫歷程失敗
          }
          try {
            await incidents.addEntry(actor, created.id, {
              type: 'note',
              text: `[KB 狀態同步提醒] 已建立事件單，但回寫 ${kb} 關聯單號時遭遇併發異動，請確認 KB 狀態並手動關聯。`,
            });
          } catch {
            // 忽略時間軸補寫失敗
          }
        }
      }

      // 之後狀態變更自動寫入關聯事件單時間軸(剛新建的單已經帶有建立紀錄,不重複寫)
      if (incidents && !createdIncidentId) {
        const targetCodes = new Set<string>();
        if (saved.incidentId) targetCodes.add(saved.incidentId);
        try {
          const open = await incidents.openByKey('kb', kb);
          for (const inc of open.items) targetCodes.add(inc.id);
        } catch {
          // 忽略查詢失敗
        }
        const fromLabel = previousStatus ? KB_STATUS_LABEL[previousStatus] : '未標記';
        const toLabel = KB_STATUS_LABEL[saved.status];
        const parts = [`[KB 狀態變更] ${kb}：${fromLabel} → ${toLabel}`];
        if (saved.reason) parts.push(`原因：${saved.reason}`);
        if (saved.until) parts.push(`有效到：${saved.until}`);
        const entryText = parts.join('；');
        for (const code of targetCodes) {
          try {
            await incidents.addEntry(actor, code, { type: 'note', text: entryText });
          } catch (err) {
            log?.warn({ kb, incidentId: code, err: (err as Error).name }, 'KB 狀態變更寫入事件單時間軸失敗');
          }
        }
      }

      return {
        kb,
        companyStatus: {
          status: saved.status,
          reason: saved.reason,
          until: saved.until,
          expired: saved.until !== null && saved.until < today,
          incidentId: saved.incidentId,
          updatedAt: saved.updatedAt,
          updatedBy: saved.updatedBy,
          version: saved.version,
        },
        createdIncidentId,
      };
    },

    async refresh(actor) {
      // 審查 !316 M2 / S1:MSRC 停用時回 424;否則於背景執行 msrc.refresh()(由 onSynced 單一處觸發 syncCatalog)並立即回 202
      if (!msrc || safeMsrcSnapshot().state === 'disabled') {
        throw new AppError(424, 'NETOPS_KB_CATALOG_UNAVAILABLE', 'MSRC KB 目錄同步未啟用');
      }
      const curNow = now();
      const wait = cooldownMs - (curNow - lastManualRefreshMs);
      if (lastManualRefreshMs > 0 && wait > 0) {
        const retryAfter = Math.ceil(wait / 1000);
        throw new AppError(429, 'NETOPS_KB_CATALOG_COOLDOWN', `剛更新過 MSRC 目錄，請 ${retryAfter} 秒後再試`, {
          retryAfter,
        });
      }

      // 冷卻在觸發前起算,失敗亦照樣計時
      lastManualRefreshMs = curNow;
      const startedAt = new Date(curNow).toISOString();
      const retryAfter = Math.ceil(cooldownMs / 1000);
      log?.info({ byEmp: actor.emp, startedAt }, '已受理手動更新 MSRC KB 目錄（背景執行）');
      void msrc.refresh().catch((err) => {
        log?.warn({ err: (err as Error)?.name ?? 'Error' }, '背景更新 MSRC KB 目錄發生例外');
      });

      return {
        accepted: true,
        startedAt,
        retryAfter,
      };
    },

    syncCatalog,

    start() {
      msrc?.start();
    },

    stop() {
      msrc?.stop();
    },
  };
}
