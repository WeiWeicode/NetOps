/**
 * 微軟 Windows Release Health 外部來源抓取與快取(P1;docs/GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md):
 *   - 只用 GET、唯讀、不送任何公司資料(KB 比對完全在本機進行)
 *   - M4: redirect: 'manual',最多跟隨 3 次且每次重導目標與最終 URL 皆須通過 safeMsUrl(https://*.microsoft.com),否則視為該來源失敗
 *   - M1: 依來源 URL 保存快取(bySource);部分來源失敗時保留該來源舊快取,只取代成功來源
 *   - M2: 讀取快取檔時驗證結構,損壞當成無快取不丟例外,絕不讓端點頁回 5xx
 */
import type { EndpointMarkStore } from './store/endpoints.js';
import {
  mergeKnownIssues,
  normalizeKnownIssueStatus,
  parseKnownIssueDocument,
  safeMsUrl,
  type KnownIssueRecord,
} from '../modules/endpoints/known-issues.js';

/** 預設微軟 Release Health 已知問題頁(已於 host2 與 host3 容器內實測皆回 HTTP 200 且含結構化 Known issues 摘要表) */
export const DEFAULT_KNOWN_ISSUES_URLS: readonly string[] = [
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-25h2',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-24h2',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-11-23h2',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-10-22h2',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-10-1809-and-windows-server-2019',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-server-2025',
  'https://learn.microsoft.com/en-us/windows/release-health/status-windows-server-2022',
];

export const DEFAULT_KNOWN_ISSUES_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_KNOWN_ISSUES_TIMEOUT_MS = 10_000;
export const DEFAULT_KNOWN_ISSUES_MAX_BYTES = 1_048_576; // 1 MB / page
const MAX_REDIRECT_HOPS = 3;

export interface KnownIssuesConfig {
  enabled: boolean;
  urls: readonly string[];
  intervalMs: number;
  timeoutMs: number;
  maxBytes: number;
}

export interface KnownIssuesCacheFile {
  fetchedAt: string;
  sourcesTotal: number;
  sourcesOk: number;
  skippedRows: number;
  issues: KnownIssueRecord[];
  /** M1: 依來源 URL 保存各頁最新成功記錄,供部分來源失敗時沿用 */
  bySource?: Record<string, KnownIssueRecord[]>;
}

export interface KnownIssuesSnapshot {
  state: 'ready' | 'empty' | 'error' | 'disabled';
  fetchedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  sourcesTotal: number;
  sourcesOk: number;
  skippedRows: number;
  issues: KnownIssueRecord[];
}

export interface KnownIssuesProvider {
  getSnapshot(): KnownIssuesSnapshot;
  refresh(): Promise<KnownIssuesSnapshot>;
  start(): void;
  stop(): void;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function sanitizeIssueRecord(raw: unknown): KnownIssueRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim() || typeof r.title !== 'string' || !r.title.trim()) return null;
  return {
    id: r.id,
    title: r.title,
    summary: typeof r.summary === 'string' ? r.summary : '',
    status: normalizeKnownIssueStatus(typeof r.status === 'string' ? r.status : 'other'),
    rawStatus: typeof r.rawStatus === 'string' ? r.rawStatus : String(r.status ?? ''),
    affectedVersions: isStringArray(r.affectedVersions) ? r.affectedVersions : [],
    kbs: isStringArray(r.kbs) ? r.kbs : [],
    resolvedByKbs: isStringArray(r.resolvedByKbs) ? r.resolvedByKbs : [],
    originatingBuilds: isStringArray(r.originatingBuilds) ? r.originatingBuilds : [],
    lastUpdated: typeof r.lastUpdated === 'string' ? r.lastUpdated : null,
    sourceUrl: safeMsUrl(typeof r.sourceUrl === 'string' ? r.sourceUrl : null),
  };
}

/** M2: 驗證快取檔結構,不合格回 null(視為無快取,不丟例外) */
export function validateKnownIssuesCache(raw: unknown): KnownIssuesCacheFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.fetchedAt !== 'string' || !Array.isArray(obj.issues)) return null;
  const issues: KnownIssueRecord[] = [];
  for (const item of obj.issues) {
    const clean = sanitizeIssueRecord(item);
    if (clean) issues.push(clean);
  }
  const bySource: Record<string, KnownIssueRecord[]> = {};
  if (obj.bySource && typeof obj.bySource === 'object' && !Array.isArray(obj.bySource)) {
    for (const [u, arr] of Object.entries(obj.bySource as Record<string, unknown>)) {
      if (!Array.isArray(arr)) continue;
      bySource[u] = arr.map(sanitizeIssueRecord).filter((x): x is KnownIssueRecord => x !== null);
    }
  } else {
    // 向下相容沒有 bySource 的舊快取檔:以 sourceUrl 去錨點推回來源
    for (const item of issues) {
      const base = item.sourceUrl?.split('#')[0];
      if (!base) continue;
      if (bySource[base]) bySource[base]!.push(item);
      else bySource[base] = [item];
    }
  }
  return {
    fetchedAt: obj.fetchedAt,
    sourcesTotal: typeof obj.sourcesTotal === 'number' && Number.isFinite(obj.sourcesTotal) ? obj.sourcesTotal : Object.keys(bySource).length,
    sourcesOk: typeof obj.sourcesOk === 'number' && Number.isFinite(obj.sourcesOk) ? obj.sourcesOk : 0,
    skippedRows: typeof obj.skippedRows === 'number' && Number.isFinite(obj.skippedRows) ? obj.skippedRows : 0,
    issues,
    bySource,
  };
}

/** 限制回應大小並讀取 UTF-8 文字,超過 maxBytes 立即中止避免 OOM */
export async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`回應大小超過上限 (${declared} > ${maxBytes} bytes)`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`回應大小超過上限 (> ${maxBytes} bytes)`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`回應大小超過上限 (> ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * M4: 安全抓取單一來源:使用 redirect: 'manual',遇到 3xx 僅在目標符合 safeMsUrl(https://*.microsoft.com)時跟隨(最多 3 次),
 * 避免重導至任意外部或內網主機;最終 res.url 若非空亦驗證為微軟 https 網域。
 */
async function fetchSafeMsSource(fetchFn: typeof fetch, initialUrl: string, timeoutMs: number): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { 'user-agent': 'GigaNexus-NetOps/1.0 (ReleaseHealth-Reader)' },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`HTTP ${res.status} 缺少 Location`);
      let resolved: string;
      try {
        resolved = new URL(loc, currentUrl).toString();
      } catch {
        throw new Error('無效的重導位址');
      }
      if (!safeMsUrl(resolved)) {
        throw new Error('重導目標非微軟 HTTPS 網域，已拒絕');
      }
      if (hop === MAX_REDIRECT_HOPS) throw new Error('重導次數超過上限');
      currentUrl = resolved;
      continue;
    }
    if (res.url && !safeMsUrl(res.url)) {
      throw new Error('最終回應位址非微軟 HTTPS 網域，已拒絕');
    }
    return res;
  }
  throw new Error('重導次數超過上限');
}

const shortSourceLabel = (u: string) => u.split(/[?#]/)[0]?.split('/').pop() || u;

export function createKnownIssuesProvider({
  config,
  store,
  fetchFn = fetch,
  now = () => Date.now(),
  onLog,
}: {
  config: KnownIssuesConfig;
  store?: Pick<EndpointMarkStore, 'readKnownIssues' | 'saveKnownIssues'>;
  fetchFn?: typeof fetch;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', msg: string, meta?: Record<string, unknown>) => void;
}): KnownIssuesProvider {
  let cached: KnownIssuesCacheFile | null = null;
  try {
    const raw = store?.readKnownIssues<unknown>() ?? null;
    if (raw !== null) {
      cached = validateKnownIssuesCache(raw);
      if (!cached) onLog?.('warn', '微軟已知問題快取檔格式不合格，已忽略並當作無快取');
    }
  } catch {
    cached = null;
  }

  let lastError: string | null = null;
  let lastErrorAt: string | null = null;
  let inflight: Promise<KnownIssuesSnapshot> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const getSnapshot = (): KnownIssuesSnapshot => {
    if (!config.enabled || !config.urls.length) {
      return {
        state: 'disabled',
        fetchedAt: cached?.fetchedAt ?? null,
        lastError: null,
        lastErrorAt: null,
        sourcesTotal: config.urls.length,
        sourcesOk: cached?.sourcesOk ?? 0,
        skippedRows: cached?.skippedRows ?? 0,
        issues: cached?.issues ?? [],
      };
    }
    if (cached && cached.issues.length > 0) {
      return {
        state: lastError ? 'error' : 'ready',
        fetchedAt: cached.fetchedAt,
        lastError,
        lastErrorAt,
        sourcesTotal: cached.sourcesTotal,
        sourcesOk: cached.sourcesOk,
        skippedRows: cached.skippedRows,
        issues: cached.issues,
      };
    }
    if (lastError) {
      return {
        state: 'error',
        fetchedAt: cached?.fetchedAt ?? null,
        lastError,
        lastErrorAt,
        sourcesTotal: config.urls.length,
        sourcesOk: cached?.sourcesOk ?? 0,
        skippedRows: cached?.skippedRows ?? 0,
        issues: [],
      };
    }
    return {
      state: cached ? 'ready' : 'empty',
      fetchedAt: cached?.fetchedAt ?? null,
      lastError: null,
      lastErrorAt: null,
      sourcesTotal: config.urls.length,
      sourcesOk: cached?.sourcesOk ?? 0,
      skippedRows: cached?.skippedRows ?? 0,
      issues: cached?.issues ?? [],
    };
  };

  const doRefresh = async (): Promise<KnownIssuesSnapshot> => {
    if (!config.enabled || !config.urls.length) return getSnapshot();
    const prevBySource = cached?.bySource ?? {};
    const nextBySource: Record<string, KnownIssueRecord[]> = {};
    let okCount = 0;
    let skippedRows = 0;
    const errors: string[] = [];
    const failedLabels: string[] = [];

    for (const url of config.urls) {
      try {
        const res = await fetchSafeMsSource(fetchFn, url, config.timeoutMs);
        if (!res.ok) {
          errors.push(`HTTP ${res.status}`);
          failedLabels.push(shortSourceLabel(url));
          if (prevBySource[url]) nextBySource[url] = prevBySource[url]!;
          continue;
        }
        const body = await readLimitedText(res, config.maxBytes);
        const parsed = parseKnownIssueDocument(body, res.headers.get('content-type'), url);
        nextBySource[url] = parsed.issues;
        skippedRows += parsed.skipped;
        okCount++;
      } catch (e) {
        const err = e as { cause?: { code?: string }; name?: string; message?: string };
        errors.push(err?.cause?.code || err?.message || err?.name || '連線失敗');
        failedLabels.push(shortSourceLabel(url));
        // M1: 失敗來源沿用舊快取中屬於該 URL 的記錄
        if (prevBySource[url]) nextBySource[url] = prevBySource[url]!;
      }
    }

    const nowIso = new Date(now()).toISOString();
    if (okCount === 0) {
      lastError = `無法取得微軟已知問題資料（${errors[0] ?? '連線失敗'}）`;
      lastErrorAt = nowIso;
      onLog?.('warn', '微軟已知問題更新失敗，保留舊快取', { sourcesTotal: config.urls.length, failedSources: failedLabels, err: lastError });
      return getSnapshot();
    }

    const merged = mergeKnownIssues(Object.values(nextBySource));
    const next: KnownIssuesCacheFile = {
      fetchedAt: nowIso,
      sourcesTotal: config.urls.length,
      sourcesOk: okCount,
      skippedRows,
      issues: merged,
      bySource: nextBySource,
    };
    cached = next;
    if (okCount < config.urls.length) {
      lastError = `部分來源抓取失敗（成功 ${okCount}/${config.urls.length}；失敗：${failedLabels.slice(0, 3).join('、')}${failedLabels.length > 3 ? '…' : ''}，失敗來源沿用舊快取）`;
      lastErrorAt = nowIso;
    } else {
      lastError = null;
      lastErrorAt = null;
    }
    try {
      store?.saveKnownIssues(next);
    } catch (e) {
      onLog?.('warn', '寫入微軟已知問題快取檔失敗', { err: String(e) });
    }
    onLog?.('info', '微軟已知問題更新完成', { sourcesOk: okCount, sourcesTotal: config.urls.length, count: merged.length, skippedRows });
    return getSnapshot();
  };

  const refresh = async (): Promise<KnownIssuesSnapshot> => {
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
      if (!config.enabled || !config.urls.length || timer) return;
      // 啟動不阻塞也不因抓取失敗影響啟動
      void refresh().catch(() => undefined);
      timer = setInterval(() => {
        void refresh().catch(() => undefined);
      }, Math.max(60_000, config.intervalMs));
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
