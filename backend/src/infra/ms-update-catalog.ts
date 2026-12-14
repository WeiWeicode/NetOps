/**
 * 微軟 MSRC Security Update Guide API(CVRF v3.0)抓取與快取(KB-1a;docs/WINUPDATE-KB-PLAN.md §3):
 *   - 公開端點 https://api.msrc.microsoft.com/cvrf/v3.0,只送 GET、不需金鑰、不帶任何公司資料
 *   - 重導安全:redirect: 'manual',最多跟隨 3 次且每次目標與最終 URL 須通過 safeMsUrl(https://*.microsoft.com)
 *   - 逾時(AbortSignal.timeout)與回應大小上限(readLimitedText),防止慢連線或超大回應 OOM
 *   - 連不到 / 逾時 / 格式錯誤時保留上一次快取(含分月快取 byRelease)並標 lastError 與資料日期,不回 5xx
 *   - 透過 infra/store 持久化本機快取(endpoints/msrc-catalog.json),重啟後即使暫時連不到微軟仍可沿用
 */
import type { EndpointMarkStore } from './store/endpoints.js';
import { readLimitedText } from './ms-release-health.js';
import { safeMsUrl } from '../modules/endpoints/known-issues.js';
import { KB_CATEGORIES, type KbCategory, type KbCveEntry, type KbSeverity } from './db/kb-catalog.js';

export const DEFAULT_MSRC_BASE_URL = 'https://api.msrc.microsoft.com/cvrf/v3.0';
export const DEFAULT_MSRC_MONTHS = 4; // 當月 + 前 3 個月
export const DEFAULT_MSRC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 每天更新一次
export const DEFAULT_MSRC_TIMEOUT_MS = 45_000; // B2: 大型月份檔(如 32.9 MB)放寬逾時至 45 秒(仍在上限 60000 內)
export const DEFAULT_MSRC_MAX_BYTES = 64 * 1024 * 1024; // B2: 調高至 64 MB / 月份 CVRF JSON(2026-Oct 實測 32.9 MB)
export const DEFAULT_MSRC_COOLDOWN_SEC = 600; // 手動更新冷卻 10 分鐘
const MAX_REDIRECT_HOPS = 3;
const MAX_CVES_PER_KB = 200;

export interface MsrcCatalogConfig {
  enabled: boolean;
  baseUrl: string;
  /** 抓取幾個最近月份(預設 4 = 當月 + 前 3 個月) */
  months: number;
  intervalMs: number;
  timeoutMs: number;
  maxBytes: number;
  cooldownSec: number;
}

export interface MsrcKbItem {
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
  releaseId: string;
}

export interface MsrcCatalogCacheFile {
  fetchedAt: string;
  releasesTotal: number;
  releasesOk: number;
  releaseIds: string[];
  skipped: number;
  items: MsrcKbItem[];
  byRelease?: Record<string, MsrcKbItem[]>;
}

export interface MsrcCatalogSnapshot {
  state: 'ready' | 'empty' | 'error' | 'disabled';
  fetchedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  releasesTotal: number;
  releasesOk: number;
  releaseIds: string[];
  skipped: number;
  items: MsrcKbItem[];
}

export interface MsrcCatalogProvider {
  getSnapshot(): MsrcCatalogSnapshot;
  refresh(): Promise<MsrcCatalogSnapshot>;
  start(): void;
  stop(): void;
}

export interface ParseMsrcCvrfResult {
  releaseId: string;
  publishedAt: string | null;
  items: MsrcKbItem[];
  skipped: number;
}

const SEVERITY_RANK: Record<KbSeverity, number> = {
  critical: 4,
  important: 3,
  moderate: 2,
  low: 1,
};

const VALID_CATEGORIES = new Set<string>(KB_CATEGORIES);
const VALID_SEVERITIES = new Set<string>(['critical', 'important', 'moderate', 'low']);

export function normalizeSeverity(raw: unknown): KbSeverity | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'critical') return 'critical';
  if (s === 'important') return 'important';
  if (s === 'moderate') return 'moderate';
  if (s === 'low') return 'low';
  return null;
}

function higherSeverity(a: KbSeverity | null, b: KbSeverity | null): KbSeverity | null {
  if (!a) return b;
  if (!b) return a;
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

/** 將 MSRC 的 KB 值(如 "5071959" 或 "KB5071959")標準化為大寫 "KB5071959",不符回 null */
export function normalizeMsrcKbId(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const full = /^KB(\d{6,8})$/i.exec(s);
  if (full) return `KB${full[1]}`;
  const digits = /^(\d{6,8})$/.exec(s);
  if (digits) return `KB${digits[1]}`;
  const embedded = /\bKB(\d{6,8})\b/i.exec(s);
  if (embedded) return `KB${embedded[1]}`;
  return null;
}

/**
 * 解析 MSRC Supercedence 欄位(支援分號、逗號或空白分隔多筆 KB,審查 !315 M1):
 *   例 "5034763; 5034441"、"KB5034763,KB5034441" → ['KB5034763', 'KB5034441']
 *   自動正規化、去重並排除 selfKb。
 */
export function parseSupercedence(raw: unknown, selfKb?: string): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const selfNorm = selfKb ? normalizeMsrcKbId(selfKb) : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of trimmed.split(/[;,\s]+/)) {
    const kb = normalizeMsrcKbId(part);
    if (!kb || kb === selfNorm || seen.has(kb)) continue;
    seen.add(kb);
    out.push(kb);
  }
  return out;
}

function extractIsoDay(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** 依 MSRC release ID(例 2026-Dec)轉成可比較的 YYYYMM 數值,格式不符回 0 */
export function releaseIdSortKey(id: string): number {
  const m = /^(\d{4})-([a-z]{3})$/i.exec(id.trim());
  if (!m) return 0;
  const mo = MONTH_INDEX[m[2]!.toLowerCase()] ?? 0;
  return mo ? Number(m[1]) * 100 + mo : 0;
}

/** 由 MSRC /updates 回應選出最新 N 個月份的 ID 與 CvrfUrl(僅接受微軟 HTTPS 網址) */
export function selectRecentMsrcReleases(
  rawJson: string,
  baseUrl: string,
  months: number,
): { id: string; url: string; releaseDate: string | null }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('MSRC 更新清單不是有效 JSON');
  }
  const arr =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { value?: unknown }).value)
      ? (parsed as { value: unknown[] }).value
      : Array.isArray(parsed)
        ? parsed
        : null;
  if (!arr) throw new Error('MSRC 更新清單缺少 value 陣列');

  const base = baseUrl.replace(/\/+$/, '');
  const list: { id: string; url: string; releaseDate: string | null; sortKey: number }[] = [];
  const seen = new Set<string>();
  for (const row of arr) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.ID === 'string' ? r.ID.trim() : '';
    if (!id || !/^\d{4}-[A-Za-z]{3}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const candidateUrl = typeof r.CvrfUrl === 'string' && r.CvrfUrl.trim() ? r.CvrfUrl.trim() : `${base}/cvrf/${id}`;
    const safe = safeMsUrl(candidateUrl) ?? safeMsUrl(`${base}/cvrf/${id}`);
    if (!safe) continue;
    const releaseDate = extractIsoDay(r.CurrentReleaseDate) ?? extractIsoDay(r.InitialReleaseDate);
    list.push({ id, url: safe, releaseDate, sortKey: releaseIdSortKey(id) });
  }
  list.sort((a, b) => b.sortKey - a.sortKey || b.id.localeCompare(a.id));
  return list.slice(0, Math.max(1, months)).map(({ id, url, releaseDate }) => ({ id, url, releaseDate }));
}

function walkProductTree(node: unknown, map: Map<string, string>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) {
    for (const item of node) walkProductTree(item, map, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.ProductID === 'string' && typeof obj.Value === 'string') {
    const id = obj.ProductID.trim();
    const val = obj.Value.trim();
    if (id && val) map.set(id, val);
  }
  if (Array.isArray(obj.FullProductName)) walkProductTree(obj.FullProductName, map, depth + 1);
  if (Array.isArray(obj.Branch)) walkProductTree(obj.Branch, map, depth + 1);
  if (Array.isArray(obj.Items)) walkProductTree(obj.Items, map, depth + 1);
}

const isDotnetProduct = (p: string) =>
  /^\s*(?:Microsoft\s+)?\.NET\b|\b\.NET\s+(?:Framework|Core|\d)/i.test(p);
const isOfficeProduct = (p: string) =>
  /\b(?:Microsoft\s+Office|Microsoft\s+365|Microsoft\s+(?:Word|Excel|Outlook|PowerPoint|SharePoint|Exchange|Visio|Project|Access|OneNote)|Office\s+20\d\d)\b/i.test(
    p,
  );
const isDefenderProduct = (p: string) => /\b(?:Microsoft|Windows)\s+Defender\b/i.test(p);
/** 審查 !315 M2:排除「.NET Framework ... on Windows 11」等附掛在 Windows 上的元件產品,只認真正屬於 Windows OS 本身的產品 */
const isPureWindowsOsProduct = (p: string) =>
  !isDotnetProduct(p) &&
  !isOfficeProduct(p) &&
  !isDefenderProduct(p) &&
  /\bWindows\s+(?:10|11|Server\s+20\d\d)\b/i.test(p);

export function classifyMsrcKb(products: readonly string[], subTypes: readonly string[]): { category: KbCategory; isLcu: boolean } {
  const joinedSub = subTypes.join(' | ');
  // B5(需求方 2026-12-14 決定):公司未使用 Hotpatch,排除於 LCU 與推算需要未裝之外,另標示 hotpatch 分類
  if (/\bHotpatch\b/i.test(joinedSub)) {
    return { category: 'hotpatch', isLcu: false };
  }
  const hasPureWindowsOs = products.some(isPureWindowsOsProduct);
  const hasDefender = products.some(isDefenderProduct);
  const hasDotnet = products.some(isDotnetProduct);
  const hasOffice = products.some(isOfficeProduct);

  // 先判斷純 Windows OS(只有純 Windows OS 產品才能成為 LCU);否則依 .NET / Office / Defender 分類(審查 !315 M2)
  if (hasPureWindowsOs) {
    const nonLcu = /\b(?:Security\s+Only|IE\s+Cumulative|Servicing\s+Stack|Feature\s+Pack)\b/i.test(joinedSub);
    const explicitLcu = /\b(?:Monthly\s+Rollup|Cumulative|Security\s+Update)\b/i.test(joinedSub) || subTypes.length === 0;
    return { category: 'os-quality', isLcu: !nonLcu && explicitLcu };
  }
  if (hasDefender) return { category: 'defender', isLcu: false };
  if (hasDotnet) return { category: 'dotnet', isLcu: false };
  if (hasOffice) return { category: 'office', isLcu: false };
  if (/\bSecurity\b/i.test(joinedSub)) return { category: 'security', isLcu: false };
  return { category: 'other', isLcu: false };
}

function buildMsrcTitle(kb: string, releaseId: string, products: readonly string[], category: KbCategory, isLcu: boolean): string {
  const sampleProducts = summarizeProductsForTitle(products);
  const typeLabel =
    category === 'hotpatch'
      ? 'Hotpatch 安全性更新'
      : category === 'os-quality'
        ? isLcu
          ? '累積安全性更新'
          : 'Windows 安全性更新'
        : category === 'dotnet'
          ? '.NET 安全性更新'
          : category === 'office'
            ? 'Office 安全性更新'
            : category === 'defender'
              ? 'Defender 更新'
              : '微軟安全性更新';
  const suffix = sampleProducts ? `（${sampleProducts}）` : '';
  return `${releaseId} ${typeLabel} ${kb}${suffix}`.slice(0, 300);
}

function summarizeProductsForTitle(products: readonly string[]): string {
  const tags = new Set<string>();
  for (const p of products) {
    if (isDotnetProduct(p)) {
      tags.add('.NET');
      continue;
    }
    if (isOfficeProduct(p)) {
      tags.add('Office');
      continue;
    }
    if (isDefenderProduct(p)) {
      tags.add('Defender');
      continue;
    }
    const w11 = /Windows\s+11\s+Version\s+(\d\dH\d)/i.exec(p);
    if (w11) {
      tags.add(`Windows 11 ${w11[1]!.toUpperCase()}`);
      continue;
    }
    const w10 = /Windows\s+10\s+Version\s+(\d\dH\d|\d{4})/i.exec(p);
    if (w10) {
      tags.add(`Windows 10 ${w10[1]!.toUpperCase()}`);
      continue;
    }
    const srv = /Windows\s+Server\s+(20\d\d(?:\s+R2)?)/i.exec(p);
    if (srv) {
      tags.add(`Windows Server ${srv[1]}`);
      continue;
    }
  }
  const list = [...tags];
  if (list.length <= 3) return list.join(' / ');
  return `${list.slice(0, 3).join(' / ')} 等 ${list.length} 項`;
}

/**
 * 解析單一月份的 MSRC CVRF v3.0 JSON 文件(純函式,不發網路請求、不拋例外)。
 * 缺欄位或格式異常的項目安全略過並計入 skipped。
 */
export function parseMsrcCvrfDocument(rawJson: string, fallbackReleaseId: string): ParseMsrcCvrfResult {
  let doc: unknown;
  try {
    doc = JSON.parse(rawJson);
  } catch {
    return { releaseId: fallbackReleaseId, publishedAt: null, items: [], skipped: 1 };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { releaseId: fallbackReleaseId, publishedAt: null, items: [], skipped: 1 };
  }
  const root = doc as Record<string, unknown>;
  const tracking = (root.DocumentTracking && typeof root.DocumentTracking === 'object'
    ? root.DocumentTracking
    : {}) as Record<string, unknown>;
  const ident = (tracking.Identification && typeof tracking.Identification === 'object'
    ? tracking.Identification
    : {}) as Record<string, unknown>;
  const identId = (ident.ID && typeof ident.ID === 'object' ? (ident.ID as Record<string, unknown>).Value : null) as string | null;
  const releaseId = typeof identId === 'string' && identId.trim() ? identId.trim().slice(0, 20) : fallbackReleaseId;
  const publishedAt = extractIsoDay(tracking.InitialReleaseDate) ?? extractIsoDay(tracking.CurrentReleaseDate);

  const productMap = new Map<string, string>();
  walkProductTree(root.ProductTree, productMap);

  const vulns = Array.isArray(root.Vulnerability) ? root.Vulnerability : null;
  if (!vulns) {
    return { releaseId, publishedAt, items: [], skipped: 1 };
  }

  interface Acc {
    kb: string;
    products: Set<string>;
    subTypes: Set<string>;
    supersedes: Set<string>;
    cves: Map<string, KbCveEntry>;
    maxSeverity: KbSeverity | null;
    infoUrl: string | null;
  }
  const byKb = new Map<string, Acc>();
  let skipped = 0;

  for (const v of vulns) {
    if (!v || typeof v !== 'object') {
      skipped++;
      continue;
    }
    const vr = v as Record<string, unknown>;
    const cve = typeof vr.CVE === 'string' ? vr.CVE.trim().toUpperCase() : '';
    const cveTitle =
      vr.Title && typeof vr.Title === 'object' && typeof (vr.Title as Record<string, unknown>).Value === 'string'
        ? ((vr.Title as Record<string, unknown>).Value as string).trim().slice(0, 200)
        : '';

    // 依 ProductID 對應此 CVE 的嚴重度(Threats Type === 3 為 Severity)
    const sevByProduct = new Map<string, KbSeverity>();
    let vulnMaxSeverity: KbSeverity | null = null;
    if (Array.isArray(vr.Threats)) {
      for (const t of vr.Threats) {
        if (!t || typeof t !== 'object') continue;
        const tr = t as Record<string, unknown>;
        if (tr.Type !== 3) continue;
        const desc =
          tr.Description && typeof tr.Description === 'object' ? (tr.Description as Record<string, unknown>).Value : null;
        const sev = normalizeSeverity(desc);
        if (!sev) continue;
        vulnMaxSeverity = higherSeverity(vulnMaxSeverity, sev);
        if (Array.isArray(tr.ProductID)) {
          for (const pid of tr.ProductID) {
            if (typeof pid !== 'string') continue;
            sevByProduct.set(pid, higherSeverity(sevByProduct.get(pid) ?? null, sev)!);
          }
        }
      }
    }

    const rems = Array.isArray(vr.Remediations) ? vr.Remediations : [];
    for (const rem of rems) {
      if (!rem || typeof rem !== 'object') continue;
      const rr = rem as Record<string, unknown>;
      // Type === 2 為 Vendor Fix(修補程式 KB)
      if (rr.Type !== 2) continue;
      const descVal =
        rr.Description && typeof rr.Description === 'object' ? (rr.Description as Record<string, unknown>).Value : rr.Description;
      const kb = normalizeMsrcKbId(descVal);
      if (!kb) continue;

      let acc = byKb.get(kb);
      if (!acc) {
        acc = {
          kb,
          products: new Set(),
          subTypes: new Set(),
          supersedes: new Set(),
          cves: new Map(),
          maxSeverity: null,
          infoUrl: null,
        };
        byKb.set(kb, acc);
      }

      if (typeof rr.SubType === 'string' && rr.SubType.trim()) {
        acc.subTypes.add(rr.SubType.trim());
      }
      for (const supKb of parseSupercedence(rr.Supercedence, kb)) {
        acc.supersedes.add(supKb);
      }
      if (!acc.infoUrl && typeof rr.URL === 'string') {
        acc.infoUrl = safeMsUrl(rr.URL);
      }

      const pids = Array.isArray(rr.ProductID) ? rr.ProductID.filter((x): x is string => typeof x === 'string') : [];
      let remSeverity: KbSeverity | null = null;
      for (const pid of pids) {
        const prodName = productMap.get(pid);
        if (prodName) acc.products.add(prodName);
        remSeverity = higherSeverity(remSeverity, sevByProduct.get(pid) ?? null);
      }
      const effectiveSev = remSeverity ?? vulnMaxSeverity;
      if (cve) {
        const prev = acc.cves.get(cve);
        const mergedSev = higherSeverity(prev?.severity ?? null, effectiveSev);
        acc.cves.set(cve, { cve, severity: mergedSev, ...(cveTitle ? { title: cveTitle } : prev?.title ? { title: prev.title } : {}) });
      }
      acc.maxSeverity = higherSeverity(acc.maxSeverity, effectiveSev);
    }
  }

  const items: MsrcKbItem[] = [];
  for (const acc of byKb.values()) {
    const products = [...acc.products].sort((a, b) => a.localeCompare(b));
    const subTypes = [...acc.subTypes];
    const { category, isLcu } = classifyMsrcKb(products, subTypes);
    const cveList = [...acc.cves.values()]
      .sort((a, b) => (SEVERITY_RANK[b.severity ?? 'low'] ?? 0) - (SEVERITY_RANK[a.severity ?? 'low'] ?? 0) || a.cve.localeCompare(b.cve))
      .slice(0, MAX_CVES_PER_KB);
    const digits = acc.kb.slice(2);
    const infoUrl = acc.infoUrl ?? safeMsUrl(`https://support.microsoft.com/help/${digits}`);
    items.push({
      kb: acc.kb,
      title: buildMsrcTitle(acc.kb, releaseId, products, category, isLcu),
      category,
      isLcu,
      publishedAt,
      products,
      supersedes: [...acc.supersedes].sort(),
      supersededBy: [],
      cveCount: acc.cves.size,
      cves: cveList,
      maxSeverity: acc.maxSeverity,
      infoUrl,
      releaseId,
    });
  }

  return { releaseId, publishedAt, items, skipped };
}

/** 合併多個月份的 MSRC KB 項目,並反推 supersededBy 關係 */
export function mergeMsrcItems(lists: readonly (readonly MsrcKbItem[])[]): MsrcKbItem[] {
  const map = new Map<string, MsrcKbItem>();
  for (const list of lists) {
    for (const item of list) {
      const prev = map.get(item.kb);
      if (!prev) {
        map.set(item.kb, {
          ...item,
          products: [...new Set(item.products)],
          supersedes: [...new Set(item.supersedes)],
          supersededBy: [...new Set(item.supersededBy)],
          cves: [...item.cves],
        });
        continue;
      }
      const cveMap = new Map<string, KbCveEntry>();
      for (const c of [...prev.cves, ...item.cves]) {
        const old = cveMap.get(c.cve);
        cveMap.set(c.cve, {
          cve: c.cve,
          severity: higherSeverity(old?.severity ?? null, c.severity),
          ...(c.title || old?.title ? { title: c.title ?? old?.title } : {}),
        });
      }
      const products = [...new Set([...prev.products, ...item.products])].sort((a, b) => a.localeCompare(b));
      const supersedes = [...new Set([...prev.supersedes, ...item.supersedes])].sort();
      // B1: 同一 KB 跨月重複出現於較新 CVRF 時,publishedAt / releaseId / title 改取最早出現的月份(CVE 與產品清單仍合併)
      const prevKey = releaseIdSortKey(prev.releaseId);
      const itemKey = releaseIdSortKey(item.releaseId);
      const itemIsEarlier =
        itemKey > 0 && prevKey > 0 ? itemKey < prevKey : itemKey > 0 && prevKey === 0;
      const publishedAt =
        prev.publishedAt && item.publishedAt
          ? prev.publishedAt <= item.publishedAt
            ? prev.publishedAt
            : item.publishedAt
          : (prev.publishedAt ?? item.publishedAt);
      const isHotpatch = prev.category === 'hotpatch' || item.category === 'hotpatch';
      const category: KbCategory = isHotpatch
        ? 'hotpatch'
        : prev.category === 'os-quality' || item.category === 'os-quality'
          ? 'os-quality'
          : itemIsEarlier
            ? item.category
            : prev.category;
      const cveList = [...cveMap.values()]
        .sort((a, b) => (SEVERITY_RANK[b.severity ?? 'low'] ?? 0) - (SEVERITY_RANK[a.severity ?? 'low'] ?? 0) || a.cve.localeCompare(b.cve))
        .slice(0, MAX_CVES_PER_KB);
      map.set(item.kb, {
        kb: prev.kb,
        title: itemIsEarlier ? item.title : prev.title,
        category,
        isLcu: isHotpatch ? false : prev.isLcu || item.isLcu,
        publishedAt,
        products,
        supersedes,
        supersededBy: [...new Set([...prev.supersededBy, ...item.supersededBy])],
        cveCount: Math.max(prev.cveCount, item.cveCount, cveMap.size),
        cves: cveList,
        maxSeverity: higherSeverity(prev.maxSeverity, item.maxSeverity),
        infoUrl: (itemIsEarlier ? item.infoUrl : prev.infoUrl) ?? item.infoUrl ?? prev.infoUrl,
        releaseId: itemIsEarlier ? item.releaseId : prev.releaseId,
      });
    }
  }

  // 反推 supersededBy:若 A.supersedes 包含 B,則 B.supersededBy 加上 A
  for (const item of map.values()) {
    for (const oldKb of item.supersedes) {
      const target = map.get(oldKb);
      if (target && !target.supersededBy.includes(item.kb)) {
        target.supersededBy.push(item.kb);
      }
    }
  }
  for (const item of map.values()) {
    item.supersededBy.sort();
  }

  return [...map.values()].sort(
    (a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')) || b.kb.localeCompare(a.kb),
  );
}

function sanitizeCachedItem(raw: unknown): MsrcKbItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kb = normalizeMsrcKbId(r.kb);
  if (!kb || typeof r.title !== 'string' || !r.title.trim()) return null;
  const category = typeof r.category === 'string' && VALID_CATEGORIES.has(r.category) ? (r.category as KbCategory) : 'other';
  const maxSeverity =
    typeof r.maxSeverity === 'string' && VALID_SEVERITIES.has(r.maxSeverity) ? (r.maxSeverity as KbSeverity) : null;
  const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []);
  const cves: KbCveEntry[] = Array.isArray(r.cves)
    ? r.cves
        .map((c): KbCveEntry | null => {
          if (!c || typeof c !== 'object') return null;
          const cr = c as Record<string, unknown>;
          if (typeof cr.cve !== 'string' || !cr.cve.trim()) return null;
          return {
            cve: cr.cve.trim(),
            severity: normalizeSeverity(cr.severity),
            ...(typeof cr.title === 'string' && cr.title.trim() ? { title: cr.title.trim() } : {}),
          };
        })
        .filter((x): x is KbCveEntry => x !== null)
    : [];
  return {
    kb,
    title: r.title.trim().slice(0, 300),
    category,
    isLcu: Boolean(r.isLcu),
    publishedAt: extractIsoDay(r.publishedAt),
    products: strArr(r.products),
    supersedes: strArr(r.supersedes),
    supersededBy: strArr(r.supersededBy),
    cveCount: typeof r.cveCount === 'number' && Number.isFinite(r.cveCount) && r.cveCount >= 0 ? Math.trunc(r.cveCount) : cves.length,
    cves,
    maxSeverity,
    infoUrl: safeMsUrl(typeof r.infoUrl === 'string' ? r.infoUrl : null),
    releaseId: typeof r.releaseId === 'string' && r.releaseId.trim() ? r.releaseId.trim().slice(0, 20) : '',
  };
}

/** 驗證本機快取檔結構,損壞時回 null(當成無快取,不丟例外) */
export function validateMsrcCache(raw: unknown): MsrcCatalogCacheFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.fetchedAt !== 'string' || !Array.isArray(obj.items)) return null;
  const items = obj.items.map(sanitizeCachedItem).filter((x): x is MsrcKbItem => x !== null);
  const byRelease: Record<string, MsrcKbItem[]> = {};
  if (obj.byRelease && typeof obj.byRelease === 'object' && !Array.isArray(obj.byRelease)) {
    for (const [rid, arr] of Object.entries(obj.byRelease as Record<string, unknown>)) {
      if (!Array.isArray(arr)) continue;
      byRelease[rid] = arr.map(sanitizeCachedItem).filter((x): x is MsrcKbItem => x !== null);
    }
  } else {
    for (const item of items) {
      if (!item.releaseId) continue;
      if (byRelease[item.releaseId]) byRelease[item.releaseId]!.push(item);
      else byRelease[item.releaseId] = [item];
    }
  }
  const releaseIds = Array.isArray(obj.releaseIds)
    ? obj.releaseIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : Object.keys(byRelease);
  return {
    fetchedAt: obj.fetchedAt,
    releasesTotal: typeof obj.releasesTotal === 'number' && Number.isFinite(obj.releasesTotal) ? obj.releasesTotal : releaseIds.length,
    releasesOk: typeof obj.releasesOk === 'number' && Number.isFinite(obj.releasesOk) ? obj.releasesOk : 0,
    releaseIds,
    skipped: typeof obj.skipped === 'number' && Number.isFinite(obj.skipped) ? obj.skipped : 0,
    items,
    byRelease,
  };
}

/** 分類 MSRC 抓取錯誤代碼(供對外固定文案;審查 !315 S1,原始錯誤只寫日誌) */
class MsrcFetchError extends Error {
  constructor(
    readonly publicLabel: string,
    readonly detail: string,
  ) {
    super(publicLabel);
    this.name = 'MsrcFetchError';
  }
}

/** 安全抓取微軟 MSRC 端點:只送 GET、不帶任何公司資料、redirect: 'manual' 限制微軟 HTTPS 網域 */
async function fetchSafeMsrc(fetchFn: typeof fetch, initialUrl: string, timeoutMs: number): Promise<Response> {
  if (!safeMsUrl(initialUrl)) {
    throw new MsrcFetchError('非微軟網域重導', 'initialUrl rejected by safeMsUrl');
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        accept: 'application/json',
        'user-agent': 'GigaNexus-NetOps/1.0 (MSRC-Catalog-Reader)',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!loc) throw new MsrcFetchError(`HTTP ${res.status}`, 'missing redirect Location');
      let resolved: string;
      try {
        resolved = new URL(loc, currentUrl).toString();
      } catch {
        throw new MsrcFetchError('非微軟網域重導', 'invalid redirect URL');
      }
      if (!safeMsUrl(resolved)) {
        throw new MsrcFetchError('非微軟網域重導', 'redirect target outside *.microsoft.com');
      }
      if (hop === MAX_REDIRECT_HOPS) throw new MsrcFetchError('連線失敗', 'redirect hop limit exceeded');
      currentUrl = resolved;
      continue;
    }
    if (res.url && !safeMsUrl(res.url)) {
      await res.body?.cancel().catch(() => undefined);
      throw new MsrcFetchError('非微軟網域重導', 'final response URL outside *.microsoft.com');
    }
    return res;
  }
  throw new MsrcFetchError('連線失敗', 'redirect hop limit exceeded');
}

/** 審查 !315 S1:對外只回固定分類文字,不外洩原始 cause.code 或上游錯誤原文 */
export function classifyFetchError(err: unknown): { publicLabel: string; rawDetail: string } {
  if (err instanceof MsrcFetchError) {
    return { publicLabel: err.publicLabel, rawDetail: err.detail };
  }
  const e = err as { cause?: { code?: string }; name?: string; message?: string };
  const rawDetail = e?.cause?.code || e?.message || e?.name || 'unknown';
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return { publicLabel: '連線逾時', rawDetail };
  }
  if (typeof e?.message === 'string' && /回應大小超過上限/.test(e.message)) {
    return { publicLabel: '回應超過大小上限', rawDetail };
  }
  if (typeof e?.message === 'string' && /JSON|value 陣列|格式/.test(e.message)) {
    return { publicLabel: '格式錯誤', rawDetail };
  }
  return { publicLabel: '連線失敗', rawDetail };
}

export function createMsrcCatalogProvider({
  config,
  store,
  fetchFn = fetch,
  now = () => Date.now(),
  onLog,
  onSynced,
}: {
  config: MsrcCatalogConfig;
  store?: Pick<EndpointMarkStore, 'readMsrcCatalog' | 'saveMsrcCatalog'>;
  fetchFn?: typeof fetch;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', msg: string, meta?: Record<string, unknown>) => void;
  onSynced?: (snap: MsrcCatalogSnapshot) => Promise<void> | void;
}): MsrcCatalogProvider {
  let cached: MsrcCatalogCacheFile | null = null;
  try {
    const raw = store?.readMsrcCatalog<unknown>() ?? null;
    if (raw !== null) {
      cached = validateMsrcCache(raw);
      if (!cached) onLog?.('warn', 'MSRC KB 目錄快取檔格式不合格，已忽略並當作無快取');
    }
  } catch {
    cached = null;
  }

  let lastError: string | null = null;
  let lastErrorAt: string | null = null;
  let inflight: Promise<MsrcCatalogSnapshot> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const getSnapshot = (): MsrcCatalogSnapshot => {
    if (!config.enabled) {
      return {
        state: 'disabled',
        fetchedAt: cached?.fetchedAt ?? null,
        lastError: null,
        lastErrorAt: null,
        releasesTotal: cached?.releasesTotal ?? 0,
        releasesOk: cached?.releasesOk ?? 0,
        releaseIds: cached?.releaseIds ?? [],
        skipped: cached?.skipped ?? 0,
        items: cached?.items ?? [],
      };
    }
    if (cached && cached.items.length > 0) {
      return {
        state: lastError ? 'error' : 'ready',
        fetchedAt: cached.fetchedAt,
        lastError,
        lastErrorAt,
        releasesTotal: cached.releasesTotal,
        releasesOk: cached.releasesOk,
        releaseIds: cached.releaseIds,
        skipped: cached.skipped,
        items: cached.items,
      };
    }
    if (lastError) {
      return {
        state: 'error',
        fetchedAt: cached?.fetchedAt ?? null,
        lastError,
        lastErrorAt,
        releasesTotal: cached?.releasesTotal ?? 0,
        releasesOk: cached?.releasesOk ?? 0,
        releaseIds: cached?.releaseIds ?? [],
        skipped: cached?.skipped ?? 0,
        items: [],
      };
    }
    return {
      state: cached ? 'ready' : 'empty',
      fetchedAt: cached?.fetchedAt ?? null,
      lastError: null,
      lastErrorAt: null,
      releasesTotal: cached?.releasesTotal ?? 0,
      releasesOk: cached?.releasesOk ?? 0,
      releaseIds: cached?.releaseIds ?? [],
      skipped: cached?.skipped ?? 0,
      items: cached?.items ?? [],
    };
  };

  const doRefresh = async (): Promise<MsrcCatalogSnapshot> => {
    if (!config.enabled) return getSnapshot();
    const nowIso = new Date(now()).toISOString();
    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const updatesUrl = `${baseUrl}/updates`;

    let releases: { id: string; url: string; releaseDate: string | null }[];
    try {
      const res = await fetchSafeMsrc(fetchFn, updatesUrl, config.timeoutMs);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new MsrcFetchError(`HTTP ${res.status}`, `updates HTTP ${res.status}`);
      }
      const body = await readLimitedText(res, Math.min(config.maxBytes, 5 * 1024 * 1024));
      releases = selectRecentMsrcReleases(body, baseUrl, config.months);
      if (!releases.length) {
        throw new MsrcFetchError('格式錯誤', 'updates empty list');
      }
    } catch (err) {
      const { publicLabel, rawDetail } = classifyFetchError(err);
      lastError = `無法取得 MSRC 更新清單（${publicLabel}）`;
      lastErrorAt = nowIso;
      onLog?.('warn', 'MSRC 更新清單抓取失敗，保留舊快取', { err: publicLabel, detail: rawDetail });
      return getSnapshot();
    }

    const prevByRelease = cached?.byRelease ?? {};
    const nextByRelease: Record<string, MsrcKbItem[]> = {};
    let okCount = 0;
    let skipped = 0;
    const errors: string[] = [];
    const rawDetails: string[] = [];
    const failedIds: string[] = [];
    const cachedFallbackIds: string[] = [];
    const missingIds: string[] = [];
    const failedDetails: { releaseId: string; errorType: string; detail: string; usedCache: boolean }[] = [];

    const recordReleaseFailure = (releaseId: string, errorType: string, detail: string) => {
      const prevItems = prevByRelease[releaseId];
      const hasPrevCache = Array.isArray(prevItems) && prevItems.length > 0;
      if (hasPrevCache) {
        nextByRelease[releaseId] = prevItems;
        cachedFallbackIds.push(releaseId);
      } else {
        missingIds.push(releaseId);
      }
      errors.push(errorType);
      rawDetails.push(`${releaseId}:${detail}`);
      failedIds.push(releaseId);
      failedDetails.push({ releaseId, errorType, detail, usedCache: hasPrevCache });
    };

    for (const rel of releases) {
      try {
        const res = await fetchSafeMsrc(fetchFn, rel.url, config.timeoutMs);
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          recordReleaseFailure(rel.id, `HTTP ${res.status}`, `HTTP ${res.status}`);
          continue;
        }
        const body = await readLimitedText(res, config.maxBytes);
        const parsed = parseMsrcCvrfDocument(body, rel.id);
        if (parsed.items.length === 0 && parsed.skipped > 0) {
          recordReleaseFailure(rel.id, '格式錯誤', 'malformed CVRF');
          continue;
        }
        // 補上 /updates 裡的發布日(若 CVRF 文件本身未填)
        const enriched = parsed.items.map((it) => ({
          ...it,
          publishedAt: it.publishedAt ?? rel.releaseDate,
        }));
        nextByRelease[rel.id] = enriched;
        skipped += parsed.skipped;
        okCount++;
      } catch (err) {
        const { publicLabel, rawDetail } = classifyFetchError(err);
        recordReleaseFailure(rel.id, publicLabel, rawDetail);
      }
    }

    if (okCount === 0) {
      const hasAnyCache = Boolean(cached && cached.items.length > 0);
      lastError =
        !hasAnyCache && missingIds.length > 0
          ? `無法取得 MSRC 安全更新資料（${errors[0] ?? '連線失敗'}；以下月份沒有資料：${missingIds.join('、')}）`
          : `無法取得 MSRC 安全更新資料（${errors[0] ?? '連線失敗'}）`;
      lastErrorAt = nowIso;
      onLog?.('warn', hasAnyCache ? 'MSRC 安全更新抓取全部失敗，保留舊快取' : 'MSRC 安全更新抓取全部失敗，目前無快取', {
        releasesTotal: releases.length,
        failedReleases: failedDetails,
        err: lastError,
        details: rawDetails,
      });
      return getSnapshot();
    }

    const merged = mergeMsrcItems(Object.values(nextByRelease));
    const next: MsrcCatalogCacheFile = {
      fetchedAt: nowIso,
      releasesTotal: releases.length,
      releasesOk: okCount,
      releaseIds: releases.map((r) => r.id),
      skipped,
      items: merged,
      byRelease: nextByRelease,
    };
    cached = next;
    if (okCount < releases.length) {
      // B4: 區分有舊快取與完全無資料的月份,不對無快取月份顯示「沿用舊快取」
      const msgParts: string[] = [`成功 ${okCount}/${releases.length}`];
      if (cachedFallbackIds.length > 0) {
        msgParts.push(`${cachedFallbackIds.join('、')} 失敗並沿用舊快取`);
      }
      if (missingIds.length > 0) {
        msgParts.push(`以下月份沒有資料：${missingIds.join('、')}`);
      }
      lastError = `部分 MSRC 月份抓取失敗（${msgParts.join('；')}）`;
      lastErrorAt = nowIso;
      // B3: 部分月份失敗時以 warn 記錄各失敗月份的 releaseId 與錯誤類型(不記回應內容)
      onLog?.('warn', '部分 MSRC 月份抓取失敗', {
        releasesOk: okCount,
        releasesTotal: releases.length,
        failedReleases: failedDetails,
      });
    } else {
      lastError = null;
      lastErrorAt = null;
    }
    try {
      store?.saveMsrcCatalog(next);
    } catch (err) {
      onLog?.('warn', '寫入 MSRC KB 目錄快取檔失敗', { err: String(err) });
    }
    onLog?.('info', 'MSRC KB 目錄更新完成', {
      releasesOk: okCount,
      releasesTotal: releases.length,
      kbCount: merged.length,
      skipped,
    });
    const snap = getSnapshot();
    if (onSynced) {
      try {
        await onSynced(snap);
      } catch (err) {
        onLog?.('warn', 'MSRC KB 目錄同步後置處理失敗', { err: String(err) });
      }
    }
    return snap;
  };

  const refresh = async (): Promise<MsrcCatalogSnapshot> => {
    if (!inflight) {
      inflight = doRefresh().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };

  return {
    getSnapshot,
    refresh,
    start() {
      if (!config.enabled || timer) return;
      void refresh().catch(() => undefined);
      timer = setInterval(() => {
        void refresh().catch(() => undefined);
      }, Math.max(300_000, config.intervalMs));
      timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
