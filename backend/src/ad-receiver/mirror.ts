/**
 * 正式區 AD 接收端非同步轉送模組(需求方 2026-12-10 決定):
 *   - 僅在正式區(GW_ENV=prod)已成功寫入 Redis 後由背景佇列轉送一份到測試區 netops-ad-receiver
 *   - 涵蓋 /ad/v1/logs、/ad/v1/heartbeat、/ad/v1/directory(directory 重新 gzip)
 *   - 佇列同時限制筆數與總位元組上限,滿了就丟棄並計數,絕不阻塞或影響正式區回應時間與狀態碼
 *   - 單次請求逾時 5 秒(可設定),最多重試 1 次;測試區回應(含心跳 directoryResync)一律不回傳給 Agent
 *   - 日誌只記類型、筆數、狀態碼與統計,絕不印出 Token、事件或物件內容;錯誤日誌節流
 */
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { AdStreamEvent } from '../infra/redis/ad-receiver.js';
import type { Log } from './app.js';
import type { DirectoryStreamMessage } from './directory-payload.js';
import type { DcIdentity } from './tokens.js';

const gzipAsync = promisify(gzip);

export const MIRROR_TOKEN_HEADER = 'x-netops-ad-mirror-token';
export const MIRROR_COMPUTER_HEADER = 'x-netops-ad-mirror-computer';

export type MirrorEndpoint = 'logs' | 'heartbeat' | 'directory';

export interface MirrorEnqueueItem {
  kind: MirrorEndpoint;
  /** 正式區 Token 對應表核對後的 DC 主機名稱(非 payload 自報值) */
  computer: string;
  /** 本筆包含的事件或物件數(心跳為 1),僅供日誌統計 */
  count: number;
  /** 已通過驗證與白名單過濾的 JSON 字串 */
  json: string;
}

export interface MirrorStats {
  queuedItems: number;
  queuedBytes: number;
  sent: number;
  failed: number;
  dropped: number;
  retried: number;
}

export interface AdMirror {
  /** 非同步放入背景轉送佇列;滿了回傳 false 並計入 dropped */
  enqueue(item: MirrorEnqueueItem): boolean;
  /** 目前佇列與累計統計 */
  stats(): MirrorStats;
  /** 等待目前佇列處理完畢(測試用) */
  drain(): Promise<void>;
  /** 停止背景轉送並中止進行中的請求(關閉容器用) */
  close(): Promise<void>;
}

export interface AdMirrorOptions {
  baseUrl: string;
  token: string;
  queueMaxItems: number;
  queueMaxBytes: number;
  timeoutMs: number;
  log: Log;
  now?: () => number;
  /** 重試前的短暫等待毫秒(預設 250;測試可設小值加快執行) */
  retryDelayMs?: number;
  /** 錯誤日誌節流間隔毫秒(預設 60_000) */
  logThrottleMs?: number;
  /** 可替換的 fetch(測試用;預設全域 fetch) */
  fetchFn?: typeof fetch;
}

interface QueuedMirrorItem extends MirrorEnqueueItem {
  bytes: number;
}

const HEARTBEAT_WHITELIST_KEYS = [
  'reportedAt',
  'agentVersion',
  'watchdogVersion',
  'agent',
  'channels',
  'directory',
  'watchdogEvents',
] as const;

/** 以正式區驗證過的事件清單重建轉送用 /ad/v1/logs JSON(排除被拒絕或未驗證的欄位) */
export function buildMirrorLogsBody(
  dc: DcIdentity,
  agentVersion: string | undefined,
  events: readonly AdStreamEvent[],
): string {
  const normalizedEvents = events.map((e) => {
    const parsed = JSON.parse(e.json) as Record<string, unknown>;
    return {
      time: parsed.time,
      channel: parsed.channel,
      eventId: parsed.eventId,
      recordId: parsed.recordId,
      logEpoch: parsed.logEpoch,
      level: parsed.level,
      provider: parsed.provider,
      message: parsed.message,
    };
  });
  return JSON.stringify({
    computer: dc.computer,
    domain: dc.domain,
    ...(agentVersion ? { agentVersion } : {}),
    events: normalizedEvents,
  });
}

/** 以正式區驗證與白名單正規化後的心跳 JSON 重建轉送用 /ad/v1/heartbeat JSON */
export function buildMirrorHeartbeatBody(dc: DcIdentity, normalizedHeartbeatJson: string): string {
  const raw = JSON.parse(normalizedHeartbeatJson) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    computer: dc.computer,
    domain: dc.domain,
  };
  for (const key of HEARTBEAT_WHITELIST_KEYS) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return JSON.stringify(out);
}

/** 以正式區白名單過濾後的目錄分段重建轉送用 /ad/v1/directory JSON(背景送出前會再 gzip) */
export function buildMirrorDirectoryBody(dc: DcIdentity, message: DirectoryStreamMessage): string {
  return JSON.stringify({
    schemaVersion: 1,
    computer: dc.computer,
    domain: dc.domain,
    ...(message.agentVersion ? { agentVersion: message.agentVersion } : {}),
    sync: message.sync,
    objects: message.objects,
  });
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createAdMirror(opts: AdMirrorOptions): AdMirror {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const now = opts.now ?? Date.now;
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const logThrottleMs = opts.logThrottleMs ?? 60_000;
  const fetchFn = opts.fetchFn ?? fetch;

  const queue: QueuedMirrorItem[] = [];
  let queuedBytes = 0;
  let sent = 0;
  let failed = 0;
  let dropped = 0;
  let retried = 0;
  let pumping = false;
  let closed = false;
  let pumpPromise: Promise<void> | null = null;
  const drainWaiters: (() => void)[] = [];
  const stop = new AbortController();

  const lastWarn = new Map<string, { at: number; skipped: number }>();
  const warn = (key: string, msg: string, extra: Record<string, unknown>) => {
    const t = now();
    const prev = lastWarn.get(key);
    if (prev && t - prev.at < logThrottleMs) {
      prev.skipped++;
      return;
    }
    lastWarn.set(key, { at: t, skipped: 0 });
    opts.log('warn', msg, { ...extra, ...(prev?.skipped ? { skippedSimilar: prev.skipped } : {}) });
  };

  const notifyIdle = () => {
    if (!pumping && queue.length === 0) {
      while (drainWaiters.length > 0) drainWaiters.shift()!();
    }
  };

  const sendOnce = async (
    item: QueuedMirrorItem,
    payload: Buffer | string,
    gzipped: boolean,
  ): Promise<{ ok: boolean; retryable: boolean; status: number | 'timeout' | 'network' }> => {
    const url = `${baseUrl}/ad/v1/${item.kind}`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [MIRROR_TOKEN_HEADER]: opts.token,
      [MIRROR_COMPUTER_HEADER]: item.computer,
      ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
    };
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
    const signal = AbortSignal.any([stop.signal, timeoutSignal]);
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: payload,
        signal,
      });
      // 測試區回應(含心跳的 directoryResync)一律丟棄,不回傳給 Agent;先取消 body 避免連線洩漏
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) return { ok: true, retryable: false, status: res.status };
      const retryable = res.status >= 500 || res.status === 429;
      return { ok: false, retryable, status: res.status };
    } catch {
      if (stop.signal.aborted) return { ok: false, retryable: false, status: 'network' };
      const isTimeout = timeoutSignal.aborted;
      return { ok: false, retryable: true, status: isTimeout ? 'timeout' : 'network' };
    }
  };

  const deliver = async (item: QueuedMirrorItem): Promise<void> => {
    let payload: Buffer | string = item.json;
    let gzipped = false;
    if (item.kind === 'directory') {
      try {
        payload = await gzipAsync(Buffer.from(item.json, 'utf8'));
        gzipped = true;
      } catch {
        failed++;
        warn(`gzip:${item.kind}`, 'AD 轉送目錄壓縮失敗', {
          kind: item.kind,
          computer: item.computer,
          count: item.count,
          failed,
        });
        return;
      }
    }

    // 最多送 2 次(首次 + 最多重試 1 次)
    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed) return;
      const result = await sendOnce(item, payload, gzipped);
      if (result.ok) {
        sent++;
        return;
      }
      if (closed) return;
      if (attempt === 0 && result.retryable) {
        retried++;
        await waitAbortable(retryDelayMs, stop.signal);
        continue;
      }
      failed++;
      warn(`send:${item.kind}:${result.status}`, 'AD 轉送到測試區失敗', {
        kind: item.kind,
        computer: item.computer,
        count: item.count,
        status: result.status,
        attempts: attempt + 1,
        failed,
      });
      return;
    }
  };

  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      while (!closed && queue.length > 0) {
        const item = queue.shift()!;
        queuedBytes = Math.max(0, queuedBytes - item.bytes);
        await deliver(item);
      }
    } finally {
      pumping = false;
      pumpPromise = null;
      if (!closed && queue.length > 0) {
        startPump();
      } else {
        notifyIdle();
      }
    }
  };

  const startPump = () => {
    if (pumping || closed) return;
    pumpPromise = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void pump().finally(resolve);
      });
    });
  };

  return {
    enqueue(item) {
      if (closed) return false;
      const bytes = Buffer.byteLength(item.json, 'utf8');
      if (queue.length >= opts.queueMaxItems || queuedBytes + bytes > opts.queueMaxBytes) {
        dropped++;
        warn('queue:full', 'AD 轉送佇列已滿,丟棄此筆(不影響正式區接收)', {
          kind: item.kind,
          computer: item.computer,
          count: item.count,
          queuedItems: queue.length,
          queuedBytes,
          dropped,
        });
        return false;
      }
      queue.push({ ...item, bytes });
      queuedBytes += bytes;
      startPump();
      return true;
    },
    stats() {
      return {
        queuedItems: queue.length,
        queuedBytes,
        sent,
        failed,
        dropped,
        retried,
      };
    },
    drain() {
      if (!pumping && queue.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        drainWaiters.push(resolve);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      queue.length = 0;
      queuedBytes = 0;
      stop.abort();
      if (pumpPromise) await pumpPromise.catch(() => undefined);
      notifyIdle();
    },
  };
}
