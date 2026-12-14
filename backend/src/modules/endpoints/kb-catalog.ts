/**
 * Windows 更新 KB 目錄純函式核心(KB-1b;docs/WINUPDATE-KB-PLAN.md §6.1、§6.2、§11 Q9/Q11):
 *   - 不依賴 Fastify、資料庫或網路
 *   - 依 SmartIT 安裝紀錄推算安裝分布;「推算需要未裝」只對 MSRC 標示適用的產品 / OS 版本計算
 *   - Windows 7 電腦列在「停止支援」區(Q9),不計入推算需要未裝
 *   - CSV 匯出沿用 shared/csv.ts(含 BOM 與公式防護),上限 10,000 筆
 */
import { AppError } from '../../errors.js';
import type {
  KbCategory,
  KbCompanyStatus,
  KbCveEntry,
  KbItemRecord,
  KbSeverity,
  KbSource,
  KbStatusRecord,
  UpsertKbItemInput,
} from '../../infra/db/kb-catalog.js';
import type { MsrcKbItem } from '../../infra/ms-update-catalog.js';
import { toCsv } from '../../shared/csv.js';
import type { KnownIssueStatus } from './known-issues.js';
import type { OsFamily } from './lifecycle.js';
import type { SmartItKbEndpointEntry, SmartItObservedKbMeta } from './service.js';
import type { UpdateCategory } from './winupdate.js';

export const MAX_KB_EXPORT_ROWS = 10_000;

export interface KbKnownIssueRef {
  id: string;
  title: string;
  status: KnownIssueStatus;
  sourceUrl: string | null;
}

export interface KbOsDistributionRow {
  product: string;
  version: string | null;
  family: OsFamily;
  installed: number;
  needed: number | null;
  failed: number;
  total: number;
}

export interface KbCatalogStatusView {
  status: KbCompanyStatus;
  reason: string | null;
  until: string | null;
  expired: boolean;
  incidentId: string | null;
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  version: string | null;
}

export interface KbCatalogItemView {
  kb: string;
  title: string;
  category: KbCategory;
  isLcu: boolean;
  publishedAt: string | null;
  products: string[];
  supersedes: string[];
  supersededBy: string[];
  cveCount: number;
  cves: KbCveEntry[];
  maxSeverity: KbSeverity | null;
  infoUrl: string | null;
  source: KbSource;
  releaseId: string | null;
  updatedAt: string;
  companyStatus: KbCatalogStatusView;
  installedCount: number;
  /** 只對 MSRC 標示適用產品計算;無 MSRC 適用產品資訊、Hotpatch 排除(B5)或 SmartIT 不可用時為 null */
  neededCount: number | null;
  failedCount: number;
  osBreakdown: KbOsDistributionRow[];
  knownIssues: KbKnownIssueRef[];
  knownIssueCount: number;
}

export interface KbCatalogListQuery {
  status?: KbCompanyStatus | '';
  category?: KbCategory | '';
  severity?: KbSeverity | '';
  hasKnownIssue?: '' | 'yes' | 'no';
  source?: KbSource | '';
  q?: string;
  sort?: 'publishedAt' | 'severity' | 'installed' | 'needed' | 'kb';
  page?: number;
  pageSize?: number;
}

export interface LegacyUnsupportedComputer {
  id: string;
  computerName: string;
  ip: string | null;
  osProduct: string;
  osBuild: string | null;
  department: string | null;
  agentLastCheckAt: string | null;
}

export interface LegacyUnsupportedBlock {
  count: number;
  recommendation: string;
  items: LegacyUnsupportedComputer[];
}

export interface KbEndpointListItem {
  id: string;
  computerName: string;
  ip: string | null;
  osProduct: string;
  osVersion: string | null;
  osFamily: OsFamily;
  osBuild: string | null;
  userAccount: string | null;
  userName: string | null;
  department: string | null;
  agentOnline: boolean | null;
  agentLastCheckAt: string | null;
  state: 'installed' | 'needed' | 'failed';
}

const KB_CODE_RE = /^KB\d{6,8}$/i;

export function normalizeKbCode(raw: string): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!KB_CODE_RE.test(s)) {
    throw new AppError(400, 'VALIDATION_FAILED', 'KB 編號格式錯誤（須為 KB 加 6–8 位數字，例 KB5135566）');
  }
  return s;
}

/** Q9: Windows 7 電腦列在「停止支援」區,不計入推算需要未裝 */
export function isWindows7Endpoint(os: { family: OsFamily; product: string }): boolean {
  return os.family === 'legacy' && /windows\s*7/i.test(os.product);
}

function mapUpdateCategoryToKbCategory(cat: UpdateCategory): KbCategory {
  if (cat === 'os-quality' || cat === 'os-feature' || cat === 'dotnet' || cat === 'office' || cat === 'defender') {
    return cat;
  }
  return 'other';
}

/** 合併 MSRC 月份資料與 SmartIT 端點出現過的 KB,產生要寫入 netops.kb_item 的清單 */
export function mergeCatalogSources(
  msrcItems: readonly MsrcKbItem[],
  observedKbs: readonly SmartItObservedKbMeta[],
  existingItems: readonly KbItemRecord[],
  nowDate: Date,
): UpsertKbItemInput[] {
  const existingMap = new Map(existingItems.map((x) => [x.kb, x]));
  const observedMap = new Map(observedKbs.map((x) => [x.kb, x]));
  const msrcMap = new Map(msrcItems.map((x) => [x.kb, x]));
  const out: UpsertKbItemInput[] = [];

  // 1. MSRC 項目(若也在 SmartIT 出現則標 msrc+smartit)
  for (const m of msrcItems) {
    const obs = observedMap.get(m.kb);
    const prev = existingMap.get(m.kb);
    const supersedes = [...new Set([...(prev?.supersedes ?? []), ...m.supersedes])].sort();
    const supersededBy = [...new Set([...(prev?.supersededBy ?? []), ...m.supersededBy])].sort();
    // M1(MR !319 審查):已存的 publishedAt 嚴格早於本次 MSRC 時保留原月份的 title / publishedAt / releaseId,避免視窗滾動後 B1 復發
    const keepPrevPublish =
      Boolean(prev?.publishedAt) && (m.publishedAt === null || prev!.publishedAt! < m.publishedAt);
    out.push({
      kb: m.kb,
      title: keepPrevPublish ? prev!.title : m.title,
      category: m.category,
      isLcu: m.isLcu,
      publishedAt: keepPrevPublish ? prev!.publishedAt : (m.publishedAt ?? prev?.publishedAt ?? null),
      products: m.products.length ? m.products : (prev?.products ?? []),
      supersedes,
      supersededBy,
      cveCount: m.cveCount,
      cves: m.cves,
      maxSeverity: m.maxSeverity,
      infoUrl: m.infoUrl ?? prev?.infoUrl ?? null,
      source: obs || prev?.source === 'smartit' || prev?.source === 'msrc+smartit' ? 'msrc+smartit' : 'msrc',
      releaseId: keepPrevPublish ? prev!.releaseId : (m.releaseId || prev?.releaseId || null),
      updatedAt: nowDate,
    });
  }

  // 2. 僅在 SmartIT 出現、不在本次 MSRC 範圍內的 KB
  for (const obs of observedKbs) {
    if (msrcMap.has(obs.kb)) continue;
    const prev = existingMap.get(obs.kb);
    if (prev && (prev.source === 'msrc' || prev.source === 'msrc+smartit')) {
      // 保留舊有 MSRC 欄位,只把 source 升級為 msrc+smartit
      if (prev.source !== 'msrc+smartit') {
        out.push({
          kb: prev.kb,
          title: prev.title,
          category: prev.category,
          isLcu: prev.isLcu,
          publishedAt: prev.publishedAt,
          products: prev.products,
          supersedes: prev.supersedes,
          supersededBy: prev.supersededBy,
          cveCount: prev.cveCount,
          cves: prev.cves,
          maxSeverity: prev.maxSeverity,
          infoUrl: prev.infoUrl,
          source: 'msrc+smartit',
          releaseId: prev.releaseId,
          updatedAt: nowDate,
        });
      }
      continue;
    }
    const kbCat = mapUpdateCategoryToKbCategory(obs.category);
    const title = obs.title && obs.title !== obs.kb ? obs.title : prev?.title ?? obs.kb;
    out.push({
      kb: obs.kb,
      title: title.slice(0, 300),
      category: prev && prev.category !== 'other' ? prev.category : kbCat,
      isLcu: prev?.isLcu ?? false,
      // 審查 !316 S10:僅在 SmartIT 出現、無 MSRC 發布日者維持 null,避免誤將端點最後安裝日當作微軟發布日
      publishedAt: prev?.publishedAt ?? null,
      products: prev?.products ?? [],
      supersedes: prev?.supersedes ?? [],
      supersededBy: prev?.supersededBy ?? [],
      cveCount: prev?.cveCount ?? 0,
      cves: prev?.cves ?? [],
      maxSeverity: prev?.maxSeverity ?? null,
      infoUrl: prev?.infoUrl ?? `https://support.microsoft.com/help/${obs.kb.slice(2)}`,
      source: 'smartit',
      releaseId: prev?.releaseId ?? null,
      updatedAt: nowDate,
    });
  }

  return out;
}

const LTSC_VERSION_MAP: Record<string, string> = {
  'LTSB 2015': '1507',
  'LTSB 2016': '1607',
  'LTSC 2019': '1809',
  'LTSC 2021': '21H2',
};

function detectServerYear(os: { product: string; build: number | null }): string | null {
  if (os.build === 26100) return '2025';
  if (os.build === 20348) return '2022';
  if (os.build === 17763) return '2019';
  if (os.build === 14393) return '2016';
  if (os.build === 9600) return '2012 R2';
  if (os.build === 9200) return '2012';
  if (os.build === 7601) return '2008 R2';
  const m = /Server\s+(20\d\d(?:\s+R2)?)/i.exec(os.product);
  return m ? m[1]!.replace(/\s+/g, ' ').toUpperCase() : null;
}

/**
 * 判斷一台電腦的 OS 是否屬於 MSRC 標示的適用產品清單(明確比對,不模糊猜測)。
 * - 沒有 MSRC 產品清單或舊版(Windows 7 等 legacy)一律回 false(Q9)。
 */
export function matchesMsrcProducts(
  os: { family: OsFamily; product: string; version: string | null; build: number | null },
  msrcProducts: readonly string[],
): boolean {
  if (!msrcProducts.length) return false;
  if (os.family === 'legacy' || os.family === 'unknown') return false;

  if (os.family === 'win11') {
    const ver = os.version?.toUpperCase() ?? null;
    if (!ver) return false;
    return msrcProducts.some((p) => {
      if (!/\bWindows\s+11\b/i.test(p)) return false;
      const m = /\bVersion\s+(\d\dH\d)\b/i.exec(p);
      if (m) return m[1]!.toUpperCase() === ver;
      // MSRC 對 Windows 11 21H2 原始版常標為 "Windows 11 for x64-based Systems" 不帶 Version
      return ver === '21H2' && !/\bVersion\b/i.test(p);
    });
  }

  if (os.family === 'win10' || os.family === 'win10-ltsc') {
    const ver = os.version ? (LTSC_VERSION_MAP[os.version] ?? os.version).toUpperCase() : null;
    if (!ver) return false;
    return msrcProducts.some((p) => {
      if (!/\bWindows\s+10\b/i.test(p)) return false;
      const m = /\bVersion\s+(\d\dH\d|\d{4})\b/i.exec(p);
      if (m) return m[1]!.toUpperCase() === ver;
      return ver === '1507' && !/\bVersion\b/i.test(p);
    });
  }

  if (os.family === 'server') {
    const year = detectServerYear(os);
    if (!year) return false;
    return msrcProducts.some((p) => {
      if (!/\bWindows\s+Server\b/i.test(p)) return false;
      if (year === '2012') {
        return /\bWindows\s+Server\s+2012\b/i.test(p) && !/\b2012\s+R2\b/i.test(p);
      }
      if (year === '2012 R2') {
        return /\bWindows\s+Server\s+2012\s+R2\b/i.test(p);
      }
      return new RegExp(`\\bWindows\\s+Server\\s+${year.replace(/\s+/g, '\\s+')}\\b`, 'i').test(p);
    });
  }

  return false;
}

const MAX_SUPERSEDE_CLOSURE_DEPTH = 24;

/**
 * 審查 !316 M1:建立 KB 取代關係的傳遞閉包(沿 supersededBy 往上找出所有較新的取代者)。
 * - 深度上限 24、使用 visited 防循環,供清單、明細與電腦分布共用(不每台電腦重算)。
 */
export function buildSupersededClosure(
  items: readonly Pick<KbItemRecord, 'kb' | 'supersededBy'>[],
): Map<string, Set<string>> {
  const direct = new Map<string, readonly string[]>();
  for (const it of items) {
    direct.set(it.kb, it.supersededBy);
  }
  const closure = new Map<string, Set<string>>();
  for (const it of items) {
    const acc = new Set<string>();
    const visited = new Set<string>([it.kb]);
    let frontier: string[] = [...it.supersededBy];
    let depth = 0;
    while (frontier.length > 0 && depth < MAX_SUPERSEDE_CLOSURE_DEPTH) {
      const next: string[] = [];
      for (const newer of frontier) {
        if (visited.has(newer)) continue;
        visited.add(newer);
        acc.add(newer);
        const upstream = direct.get(newer);
        if (upstream?.length) {
          for (const up of upstream) {
            if (!visited.has(up)) next.push(up);
          }
        }
      }
      frontier = next;
      depth++;
    }
    closure.set(it.kb, acc);
  }
  return closure;
}

/** 判斷單台電腦對某支 KB 的狀態(依 SmartIT 安裝紀錄推算) */
export function evaluateEndpointKbState(
  ep: SmartItKbEndpointEntry,
  item: Pick<KbItemRecord, 'kb' | 'products' | 'supersededBy'> & { category?: KbCategory },
  supersededByClosure?: ReadonlySet<string>,
): 'installed' | 'needed' | 'failed' | 'none' {
  if (ep.installedKbs.has(item.kb)) return 'installed';
  if (ep.failedKbs.has(item.kb)) return 'failed';
  // B5: 公司未啟用 Hotpatch,任何電腦皆不計入推算需要未裝
  if (item.category === 'hotpatch') return 'none';
  if (!item.products.length) return 'none';
  if (!matchesMsrcProducts(ep.os, item.products)) return 'none';
  // 若此 KB 已被任何較新 KB(含傳遞閉包)取代且電腦已安裝任一取代者,不再計入推算需要未裝(審查 !316 M1)
  const superseding: Iterable<string> = supersededByClosure ?? item.supersededBy;
  for (const newer of superseding) {
    if (ep.installedKbs.has(newer)) return 'none';
  }
  return 'needed';
}

export function buildStatusView(status: KbStatusRecord | null, today: string): KbCatalogStatusView {
  if (!status) {
    return {
      status: 'new',
      reason: null,
      until: null,
      expired: false,
      incidentId: null,
      updatedAt: null,
      updatedBy: null,
      version: null,
    };
  }
  return {
    status: status.status,
    reason: status.reason,
    until: status.until,
    expired: status.until !== null && status.until < today,
    incidentId: status.incidentId,
    updatedAt: status.updatedAt,
    updatedBy: status.updatedBy,
    version: status.version,
  };
}

/** 計算單支 KB 的安裝分布、OS 分布與已知問題 */
export function computeKbCatalogItem(
  item: KbItemRecord,
  status: KbStatusRecord | null,
  endpoints: readonly SmartItKbEndpointEntry[],
  smartItAvailable: boolean,
  knownIssues: readonly KbKnownIssueRef[],
  today: string,
  supersededByClosure?: ReadonlySet<string>,
): KbCatalogItemView {
  const canInferNeeded = smartItAvailable && item.products.length > 0 && item.category !== 'hotpatch';
  let installedCount = 0;
  let neededCount = canInferNeeded ? 0 : null;
  let failedCount = 0;

  const osMap = new Map<
    string,
    { product: string; version: string | null; family: OsFamily; installed: number; needed: number; failed: number; total: number }
  >();

  if (smartItAvailable) {
    for (const ep of endpoints) {
      const state = evaluateEndpointKbState(ep, item, supersededByClosure);
      if (state === 'installed') installedCount++;
      else if (state === 'needed' && neededCount !== null) neededCount++;
      else if (state === 'failed') failedCount++;

      if (state === 'none') continue;
      const key = `${ep.os.product}|${ep.os.version ?? ''}|${ep.os.family}`;
      let row = osMap.get(key);
      if (!row) {
        row = {
          product: ep.os.product,
          version: ep.os.version,
          family: ep.os.family,
          installed: 0,
          needed: 0,
          failed: 0,
          total: 0,
        };
        osMap.set(key, row);
      }
      if (state === 'installed') row.installed++;
      else if (state === 'needed') row.needed++;
      else if (state === 'failed') row.failed++;
      row.total++;
    }
  }

  const osBreakdown: KbOsDistributionRow[] = [...osMap.values()]
    .map((r) => ({
      product: r.product,
      version: r.version,
      family: r.family,
      installed: r.installed,
      needed: canInferNeeded ? r.needed : null,
      failed: r.failed,
      total: r.total,
    }))
    .sort((a, b) => b.total - a.total || a.product.localeCompare(b.product));

  return {
    ...item,
    companyStatus: buildStatusView(status, today),
    installedCount,
    neededCount,
    failedCount,
    osBreakdown,
    knownIssues: [...knownIssues],
    knownIssueCount: knownIssues.length,
  };
}

/** 收集 Windows 7 停止支援電腦清單(Q9) */
export function buildLegacyUnsupportedBlock(endpoints: readonly SmartItKbEndpointEntry[]): LegacyUnsupportedBlock {
  const items: LegacyUnsupportedComputer[] = endpoints
    .filter((ep) => isWindows7Endpoint(ep.os))
    .map((ep) => ({
      id: ep.id,
      computerName: ep.computerName,
      ip: ep.ip,
      osProduct: ep.os.product,
      osBuild: ep.os.buildText,
      department: ep.user.department,
      agentLastCheckAt: ep.agent.lastCheckAt,
    }))
    .sort((a, b) => a.computerName.localeCompare(b.computerName));
  return {
    count: items.length,
    recommendation: 'Windows 7 已停止支援，不再列入 KB 適用與派送範圍，建議優先安排汰換或升級至 Windows 11。',
    items,
  };
}

const SEVERITY_ORDER: Record<KbSeverity, number> = {
  critical: 4,
  important: 3,
  moderate: 2,
  low: 1,
};

export function filterAndSortKbCatalog(items: readonly KbCatalogItemView[], q: KbCatalogListQuery): KbCatalogItemView[] {
  const kw = String(q.q ?? '').trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (q.status && item.companyStatus.status !== q.status) return false;
    if (q.category && item.category !== q.category) return false;
    if (q.severity && item.maxSeverity !== q.severity) return false;
    if (q.source && item.source !== q.source) return false;
    if (q.hasKnownIssue === 'yes' && item.knownIssueCount === 0) return false;
    if (q.hasKnownIssue === 'no' && item.knownIssueCount > 0) return false;
    if (kw) {
      const hit =
        item.kb.toLowerCase().includes(kw) ||
        item.title.toLowerCase().includes(kw) ||
        item.products.some((p) => p.toLowerCase().includes(kw)) ||
        item.cves.some((c) => c.cve.toLowerCase().includes(kw)) ||
        (item.companyStatus.reason ?? '').toLowerCase().includes(kw);
      if (!hit) return false;
    }
    return true;
  });

  const sort = q.sort ?? 'publishedAt';
  return [...filtered].sort((a, b) => {
    if (sort === 'severity') {
      const sa = a.maxSeverity ? SEVERITY_ORDER[a.maxSeverity] : 0;
      const sb = b.maxSeverity ? SEVERITY_ORDER[b.maxSeverity] : 0;
      if (sb !== sa) return sb - sa;
      if (b.cveCount !== a.cveCount) return b.cveCount - a.cveCount;
    } else if (sort === 'installed') {
      if (b.installedCount !== a.installedCount) return b.installedCount - a.installedCount;
    } else if (sort === 'needed') {
      const na = a.neededCount ?? -1;
      const nb = b.neededCount ?? -1;
      if (nb !== na) return nb - na;
    } else if (sort === 'kb') {
      return b.kb.localeCompare(a.kb);
    }
    return String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')) || b.kb.localeCompare(a.kb);
  });
}

export const KB_STATUS_LABEL: Record<KbCompanyStatus, string> = {
  new: '新發布',
  observing: '觀察中',
  approved: '核准',
  paused: '暫緩',
  recalled: '撤回',
  'not-applicable': '不適用',
  superseded: '已取代',
};

const KB_CATEGORY_LABEL: Record<KbCategory, string> = {
  'os-quality': 'OS 品質 / 累積更新',
  'os-feature': 'OS 功能更新',
  security: '安全性更新',
  dotnet: '.NET 更新',
  office: 'Office 更新',
  defender: 'Defender 更新',
  hotpatch: 'Hotpatch',
  other: '其他',
};

const KB_SEVERITY_LABEL: Record<KbSeverity, string> = {
  critical: '重大',
  important: '重要',
  moderate: '中等',
  low: '低',
};

const KB_EXPORT_COLUMNS = [
  'KB',
  '標題',
  '分類',
  '累積更新(LCU)',
  '發布日',
  'CVE 數',
  '最高嚴重度',
  '已裝台數(SmartIT)',
  '推算需要未裝台數(依 SmartIT 推算)',
  '近期失敗台數',
  '微軟已知問題數',
  '公司狀態',
  '狀態原因',
  '有效到',
  '關聯事件單',
  '來源',
  '適用產品',
  '微軟說明連結',
];

export function buildKbCatalogCsv(items: readonly KbCatalogItemView[]): string {
  if (items.length > MAX_KB_EXPORT_ROWS) {
    throw new AppError(422, 'NETOPS_EXPORT_TOO_LARGE', `匯出筆數超過上限（${MAX_KB_EXPORT_ROWS} 筆），請縮小篩選範圍`);
  }
  const rows = items.map((i): (string | number)[] => [
    i.kb,
    i.title,
    KB_CATEGORY_LABEL[i.category],
    i.isLcu ? '是' : '否',
    i.publishedAt ?? '',
    i.cveCount,
    i.maxSeverity ? KB_SEVERITY_LABEL[i.maxSeverity] : '',
    i.installedCount,
    i.neededCount === null ? (i.category === 'hotpatch' ? '不適用(Hotpatch)' : '無法推算') : i.neededCount,
    i.failedCount,
    i.knownIssueCount,
    KB_STATUS_LABEL[i.companyStatus.status] + (i.companyStatus.expired ? '(已過期)' : ''),
    i.companyStatus.reason ?? '',
    i.companyStatus.until ?? '',
    i.companyStatus.incidentId ?? '',
    i.source,
    i.products.join(' / '),
    i.infoUrl ?? '',
  ]);
  return toCsv(KB_EXPORT_COLUMNS, rows);
}
