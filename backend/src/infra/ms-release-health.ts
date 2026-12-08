/**
 * 微軟 Windows Release Health 外部來源抓取與快取(P1;docs/GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md):
 *   - 只用 GET、唯讀、不送任何公司資料(KB 比對完全在本機進行)
 *   - 來源 URL 清單、抓取間隔、逾時、最大回應大小皆由設定提供(下列具名常數為預設值)
 *   - 結果快取於 infra/store (endpoints/known-issues.json);抓取失敗保留舊快取並記 lastError,絕不影響端點頁或導致 5xx
 */
import type { EndpointMarkStore } from './store/endpoints.js';
import {
  mergeKnownIssues,
  parseKnownIssueDocument,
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
    cached = store?.readKnownIssues<KnownIssuesCacheFile>() ?? null;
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
    const lists: KnownIssueRecord[][] = [];
    let okCount = 0;
    let skippedRows = 0;
    const errors: string[] = [];

    for (const url of config.urls) {
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(config.timeoutMs),
          headers: { 'user-agent': 'GigaNexus-NetOps/1.0 (ReleaseHealth-Reader)' },
        });
        if (!res.ok) {
          errors.push(`HTTP ${res.status}`);
          continue;
        }
        const body = await readLimitedText(res, config.maxBytes);
        const parsed = parseKnownIssueDocument(body, res.headers.get('content-type'), url);
        lists.push(parsed.issues);
        skippedRows += parsed.skipped;
        okCount++;
      } catch (e) {
        const err = e as { cause?: { code?: string }; name?: string; message?: string };
        errors.push(err?.cause?.code || err?.name || err?.message || '連線失敗');
      }
    }

    const nowIso = new Date(now()).toISOString();
    if (okCount === 0) {
      lastError = `無法取得微軟已知問題資料（${errors[0] ?? '連線失敗'}）`;
      lastErrorAt = nowIso;
      onLog?.('warn', '微軟已知問題更新失敗，保留舊快取', { sourcesTotal: config.urls.length, err: lastError });
      return getSnapshot();
    }

    const merged = mergeKnownIssues(lists);
    const next: KnownIssuesCacheFile = {
      fetchedAt: nowIso,
      sourcesTotal: config.urls.length,
      sourcesOk: okCount,
      skippedRows,
      issues: merged,
    };
    cached = next;
    if (okCount < config.urls.length) {
      lastError = `部分來源抓取失敗（成功 ${okCount}/${config.urls.length}）`;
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
      void refresh();
      timer = setInterval(() => {
        void refresh();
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
