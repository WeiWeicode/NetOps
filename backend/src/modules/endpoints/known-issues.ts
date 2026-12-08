/**
 * 微軟 Windows Release Health 已知問題解析與 KB 對照(P1;docs/GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md):
 *   - 全部為純函式,不發網路請求、不碰檔案系統
 *   - 僅依結構化提供之 KB 編號(KB\d{6,8})精準對照,不做模糊文字猜測
 *   - 欄位缺漏或格式異常時略過該筆並計數,不拋例外
 */

export type KnownIssueStatus = 'investigating' | 'confirmed' | 'mitigated' | 'resolved' | 'paused' | 'other';

export interface KnownIssueRecord {
  /** 問題識別碼(如 ms-5112msg) */
  id: string;
  /** 問題標題(純文字) */
  title: string;
  /** 簡要說明(純文字,最多 300 字) */
  summary: string;
  /** 正規化狀態 */
  status: KnownIssueStatus;
  /** 微軟原始狀態文字 */
  rawStatus: string;
  /** 受影響的 Windows 版本清單(如 Windows 11 24H2) */
  affectedVersions: string[];
  /** 造成問題的起源更新 KB 編號(大寫,如 KB5132061) */
  kbs: string[];
  /** 已解決此問題的修補 KB 編號(若有) */
  resolvedByKbs: string[];
  /** 起源 OS 組建(如 26100.9974) */
  originatingBuilds: string[];
  /** 最後更新日期(YYYY-MM-DD 或原始文字) */
  lastUpdated: string | null;
  /** 官方來源連結(經 safeMsUrl 驗證為 https://*.microsoft.com,否則 null) */
  sourceUrl: string | null;
}

export interface ParseReleaseHealthResult {
  issues: KnownIssueRecord[];
  /** 因缺欄位或格式異常而略過的列數 */
  skipped: number;
}

export interface MatchedKnownIssueRef {
  id: string;
  title: string;
  status: KnownIssueStatus;
  kbs: string[];
  sourceUrl: string | null;
}

/**
 * M3 外部連結白名單:只接受 https: 且主機為 microsoft.com 或 *.microsoft.com,否則回 null(防釣魚與 javascript:)。
 */
export function safeMsUrl(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'microsoft.com' && !host.endsWith('.microsoft.com')) return null;
  return u.toString();
}

const KB_RE = /\bKB\d{6,8}\b/gi;
const BUILD_RE = /\b\d{5}\.\d+\b/g;

/** 從文字中抽取去重且大寫的 KB 編號(KB + 6–8 位數字) */
export function extractKbs(text: string | null | undefined): string[] {
  const s = String(text ?? '');
  if (!s) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of s.matchAll(KB_RE)) {
    const kb = m[0].toUpperCase();
    if (!seen.has(kb)) {
      seen.add(kb);
      out.push(kb);
    }
  }
  return out;
}

function decodeHtmlEntities(s: string): string {
  // 先解具名與數字實體(含十六進位 &#x..;),最後才解 &amp; 以避免 &amp;lt; 二次解碼成 <
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isInteger(cp) && cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, n) => {
      const cp = Number(n);
      return Number.isInteger(cp) && cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/gi, '&');
}

function stripHtml(html: string): string {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeKnownIssueStatus(raw: string | null | undefined): KnownIssueStatus {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'other';
  if (/pause|hold|safeguard|suspend|暫停/.test(s)) return 'paused';
  if (/resolv|fixed|已解決/.test(s)) return 'resolved';
  if (/mitigat|workaround|已緩解/.test(s)) return 'mitigated';
  if (/confirm|已確認/.test(s)) return 'confirmed';
  if (/investigat|調查/.test(s)) return 'investigating';
  return 'other';
}

/** 由來源 URL 推斷 Windows 版本標籤(如 status-windows-11-24h2 -> Windows 11 24H2) */
export function inferOsLabelFromUrl(sourceUrl: string): string {
  const slug = sourceUrl.split(/[?#]/)[0]?.split('/').pop()?.toLowerCase() ?? '';
  const known: Record<string, string> = {
    'status-windows-11-25h2': 'Windows 11 25H2',
    'status-windows-11-24h2': 'Windows 11 24H2',
    'status-windows-11-23h2': 'Windows 11 23H2',
    'status-windows-11-22h2': 'Windows 11 22H2',
    'status-windows-10-22h2': 'Windows 10 22H2',
    'status-windows-10-1809-and-windows-server-2019': 'Windows 10 1809 / Server 2019',
    'status-windows-10-1607-and-windows-server-2016': 'Windows 10 1607 / Server 2016',
    'status-windows-server-2025': 'Windows Server 2025',
    'status-windows-server-2022': 'Windows Server 2022',
  };
  if (known[slug]) return known[slug];
  if (slug.startsWith('status-')) return slug.slice(7).replace(/-/g, ' ');
  return 'Windows';
}

function makeSlugId(prefix: string, title: string): string {
  let h = 2166136261;
  for (let i = 0; i < title.length; i++) {
    h ^= title.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}-${(h >>> 0).toString(36)}`;
}

/**
 * 解析微軟 Learn Windows Release Health 頁面的已知問題摘要表(HTML)。
 * 目標結構:含 `Summary`、`Originating update`、`Status`、`Last updated` 欄位的表格。
 * 若找不到目標表格、列數不足或缺少標題/有效內容,安全略過並計入 skipped。
 */
export function parseReleaseHealthHtml(html: string, sourceUrl: string, osLabel?: string): ParseReleaseHealthResult {
  if (typeof html !== 'string' || !html.trim()) return { issues: [], skipped: 0 };
  const targetOs = osLabel || inferOsLabelFromUrl(sourceUrl);
  const tables = html.match(/<table\b[\s\S]*?<\/table>/gi) ?? [];
  const summaryTable = tables.find(
    (t) =>
      /<th\b[^>]*>[\s\S]*?Summary[\s\S]*?<\/th>/i.test(t) &&
      /<th\b[^>]*>[\s\S]*?Originating\s+update[\s\S]*?<\/th>/i.test(t) &&
      /<th\b[^>]*>[\s\S]*?Status[\s\S]*?<\/th>/i.test(t),
  );
  if (!summaryTable) return { issues: [], skipped: 0 };

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(summaryTable);
  const body = tbodyMatch ? tbodyMatch[1]! : summaryTable;
  const rows = body.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];

  const issues: KnownIssueRecord[] = [];
  let skipped = 0;

  for (const rowHtml of rows) {
    if (/<th\b/i.test(rowHtml)) continue;
    const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1] ?? '');
    if (cells.length < 3) {
      skipped++;
      continue;
    }
    const [summaryCell = '', origCell = '', statusCell = '', updatedCell = ''] = cells;
    // 標題優先取 <a><b>...</b></a> 或 <b>...</b> 或 <a>...</a>
    const titleMatch =
      /<a\b[^>]*>[\s\S]*?<b\b[^>]*>([\s\S]*?)<\/b>[\s\S]*?<\/a>/i.exec(summaryCell) ??
      /<b\b[^>]*>([\s\S]*?)<\/b>/i.exec(summaryCell) ??
      /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(summaryCell);
    const title = stripHtml(titleMatch ? titleMatch[1]! : '').slice(0, 200);
    if (!title) {
      skipped++;
      continue;
    }

    const fullSummaryText = stripHtml(summaryCell);
    const descText = fullSummaryText.startsWith(title) ? fullSummaryText.slice(title.length).trim() : fullSummaryText;
    const summary = descText.slice(0, 300);

    const anchorMatch = /href="#([a-z0-9_-]+)"/i.exec(summaryCell);
    const msgIdMatch = /id="(\d+msg)"/i.exec(summaryCell);
    const id = msgIdMatch ? `ms-${msgIdMatch[1]}` : anchorMatch ? `ms-${anchorMatch[1]}` : makeSlugId('ms', title);
    const baseUrl = sourceUrl.split('#')[0] ?? sourceUrl;
    const issueUrl = safeMsUrl(anchorMatch ? `${baseUrl}#${anchorMatch[1]}` : baseUrl);

    const kbs = extractKbs(origCell);
    const originatingBuilds = [...new Set([...origCell.matchAll(BUILD_RE)].map((m) => m[0]))];
    const resolvedByKbs = extractKbs(statusCell);
    const rawStatus = stripHtml(statusCell).replace(/\bKB\d{6,8}\b/gi, '').trim().slice(0, 60);
    const status = normalizeKnownIssueStatus(rawStatus);

    const updatedText = stripHtml(updatedCell);
    const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(updatedText);
    const lastUpdated = dateMatch ? dateMatch[1]! : updatedText ? updatedText.slice(0, 40) : null;

    issues.push({
      id,
      title,
      summary,
      status,
      rawStatus: rawStatus || status,
      affectedVersions: [targetOs],
      kbs,
      resolvedByKbs,
      originatingBuilds,
      lastUpdated,
      sourceUrl: issueUrl,
    });
  }

  return { issues, skipped };
}

/**
 * 解析結構化 JSON 已知問題清單(保留給未來 JSON feed 或人工維護檔相容):
 *   格式: `{ issues: [{ id?, title, summary?, status?, affectedVersions?, kbs?, resolvedByKbs?, lastUpdated?, sourceUrl? }] }`
 */
export function parseKnownIssuesJson(rawJson: string, sourceUrl: string): ParseReleaseHealthResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { issues: [], skipped: 1 };
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { issues?: unknown }).issues)
      ? (parsed as { issues: unknown[] }).issues
      : null;
  if (!arr) return { issues: [], skipped: 1 };

  const issues: KnownIssueRecord[] = [];
  let skipped = 0;
  for (const item of arr) {
    if (!item || typeof item !== 'object') {
      skipped++;
      continue;
    }
    const r = item as Record<string, unknown>;
    const title = typeof r.title === 'string' ? r.title.trim().slice(0, 200) : '';
    if (!title) {
      skipped++;
      continue;
    }
    const kbs = Array.isArray(r.kbs) ? extractKbs(r.kbs.map(String).join(' ')) : extractKbs(String(r.kbs ?? ''));
    const resolvedByKbs = Array.isArray(r.resolvedByKbs) ? extractKbs(r.resolvedByKbs.map(String).join(' ')) : [];
    const affectedVersions = Array.isArray(r.affectedVersions)
      ? r.affectedVersions.map((x) => String(x).trim()).filter(Boolean)
      : [inferOsLabelFromUrl(sourceUrl)];
    const rawStatus = typeof r.status === 'string' ? r.status.trim().slice(0, 60) : 'investigating';
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 80) : makeSlugId('json', title);
    const url = safeMsUrl(typeof r.sourceUrl === 'string' ? r.sourceUrl : sourceUrl);
    issues.push({
      id,
      title,
      summary: typeof r.summary === 'string' ? r.summary.trim().slice(0, 300) : '',
      status: normalizeKnownIssueStatus(rawStatus),
      rawStatus,
      affectedVersions: affectedVersions.length ? affectedVersions : ['Windows'],
      kbs,
      resolvedByKbs,
      originatingBuilds: Array.isArray(r.originatingBuilds) ? r.originatingBuilds.map(String).filter(Boolean) : [],
      lastUpdated: typeof r.lastUpdated === 'string' && r.lastUpdated.trim() ? r.lastUpdated.trim().slice(0, 40) : null,
      sourceUrl: url,
    });
  }
  return { issues, skipped };
}

/** 依內容類型自動選擇 JSON 或 Microsoft Release Health HTML 解析器 */
export function parseKnownIssueDocument(body: string, contentType: string | null | undefined, sourceUrl: string): ParseReleaseHealthResult {
  const ct = String(contentType ?? '').toLowerCase();
  const trimmed = body.trimStart();
  if (ct.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return parseKnownIssuesJson(body, sourceUrl);
  }
  return parseReleaseHealthHtml(body, sourceUrl);
}

/** 合併跨多頁(如 Windows 11 24H2 與 25H2 共用同一個微軟問題編號)的已知問題 */
export function mergeKnownIssues(lists: readonly (readonly KnownIssueRecord[])[]): KnownIssueRecord[] {
  const map = new Map<string, KnownIssueRecord>();
  const uniq = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
  for (const list of lists) {
    for (const item of list) {
      const prev = map.get(item.id);
      if (!prev) {
        map.set(item.id, {
          ...item,
          affectedVersions: [...new Set(item.affectedVersions)],
          kbs: [...new Set(item.kbs)],
          resolvedByKbs: [...new Set(item.resolvedByKbs)],
          originatingBuilds: [...new Set(item.originatingBuilds)],
        });
      } else {
        prev.affectedVersions = uniq(prev.affectedVersions, item.affectedVersions);
        prev.kbs = uniq(prev.kbs, item.kbs);
        prev.resolvedByKbs = uniq(prev.resolvedByKbs, item.resolvedByKbs);
        prev.originatingBuilds = uniq(prev.originatingBuilds, item.originatingBuilds);
        if (item.lastUpdated && (!prev.lastUpdated || item.lastUpdated > prev.lastUpdated)) {
          prev.lastUpdated = item.lastUpdated;
        }
      }
    }
  }
  return [...map.values()];
}

const STATUS_PRIORITY: Record<KnownIssueStatus, number> = {
  paused: 0,
  confirmed: 1,
  investigating: 2,
  mitigated: 3,
  other: 4,
  resolved: 5,
};

export function compareKnownIssuePriority(a: { affectedPcs: number; status: KnownIssueStatus; lastUpdated: string | null }, b: { affectedPcs: number; status: KnownIssueStatus; lastUpdated: string | null }): number {
  if (b.affectedPcs !== a.affectedPcs) return b.affectedPcs - a.affectedPcs;
  const sp = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
  if (sp !== 0) return sp;
  return String(b.lastUpdated ?? '').localeCompare(String(a.lastUpdated ?? ''));
}

/**
 * 精準 KB 對照:單台電腦的已安裝 hotfix KB 與近期 hotfixlog KB 集合,對照已知問題的起源 KB 清單。
 * 若該問題有列出 resolvedByKbs 且電腦已安裝其中一個修補 KB,仍可從 KB 比對邏輯區分(此處以起源 KB 命中為主,不模糊猜測)。
 */
export function matchKnownIssuesByKbs(computerKbs: ReadonlySet<string>, issues: readonly KnownIssueRecord[]): MatchedKnownIssueRef[] {
  if (!computerKbs.size || !issues.length) return [];
  const matched: MatchedKnownIssueRef[] = [];
  for (const issue of issues) {
    if (!issue.kbs.length) continue;
    const hitKbs = issue.kbs.filter((kb) => computerKbs.has(kb));
    if (!hitKbs.length) continue;
    matched.push({
      id: issue.id,
      title: issue.title,
      status: issue.status,
      kbs: hitKbs,
      sourceUrl: issue.sourceUrl,
    });
  }
  return matched;
}
