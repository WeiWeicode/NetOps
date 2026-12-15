/**
 * 正式區 NAS Syslog 非同步 TLS 轉送模組(NS-5;NQ3 ②、比照 D52 與 ad-receiver/mirror.ts):
 *   - 僅在正式區(GW_ENV=prod)寫入 Redis 成功後,將原始 Syslog 放進背景有上限佇列(筆數 + 總位元組),
 *     滿了就丟棄並計數,絕不阻塞或影響正式區接收
 *   - 走 TLS 並驗證測試區憑證(rejectUnauthorized: true + 指定 CA);以 octet-counting 轉送原始訊息,不改 HOSTNAME
 *   - 單次逾時 5 秒(可設定),最多重試 1 次;測試區停機或緩慢不影響正式區
 *   - 日誌只印計數與錯誤碼,絕不印出訊息內容
 */
import { isIP } from 'node:net';
import * as tls from 'node:tls';

export type Log = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface NasMirrorItem {
  /** 已驗證的白名單主機名稱(僅供日誌統計,轉送內容以 raw 原文為準) */
  host: string;
  raw: string;
}

export interface NasMirrorStats {
  queuedItems: number;
  queuedBytes: number;
  sent: number;
  failed: number;
  dropped: number;
  retried: number;
}

export interface NasMirror {
  enqueue(item: NasMirrorItem): boolean;
  stats(): NasMirrorStats;
  drain(): Promise<void>;
  close(): Promise<void>;
}

export interface NasMirrorSocket {
  readonly destroyed: boolean;
  readonly writable: boolean;
  write(data: Buffer, cb?: (err?: Error | null) => void): boolean;
  destroy(): void;
  once(event: 'error' | 'close', listener: (...args: unknown[]) => void): this;
  off(event: 'error' | 'close', listener: (...args: unknown[]) => void): this;
}

export type NasMirrorConnectFn = (opts: {
  host: string;
  port: number;
  ca: Buffer;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<NasMirrorSocket>;

export interface NasMirrorOptions {
  host: string;
  port: number;
  ca: Buffer;
  queueMaxItems: number;
  queueMaxBytes: number;
  timeoutMs: number;
  log: Log;
  now?: () => number;
  retryDelayMs?: number;
  logThrottleMs?: number;
  /** 可替換的 TLS 連線建立函式(測試用) */
  connectFn?: NasMirrorConnectFn;
}

interface QueuedItem extends NasMirrorItem {
  frame: Buffer;
  bytes: number;
}

function defaultTlsConnect(opts: {
  host: string;
  port: number;
  ca: Buffer;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<NasMirrorSocket> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const tlsOpts: tls.ConnectionOptions = {
      host: opts.host,
      port: opts.port,
      ca: opts.ca,
      rejectUnauthorized: true,
      // RFC 6066: SNI 不可為 IP 位址,只有主機名稱才設 servername
      ...(isIP(opts.host) === 0 ? { servername: opts.host } : {}),
    };
    const sock = tls.connect(tlsOpts);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      sock.off('secureConnect', onConnect);
      sock.off('error', onError);
      sock.off('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sock);
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error('CLOSED_BEFORE_HANDSHAKE'));
    const onAbort = () => fail(new Error('ABORTED'));
    const timer = setTimeout(() => fail(new Error('TIMEOUT')), opts.timeoutMs);

    sock.once('secureConnect', onConnect);
    sock.once('error', onError);
    sock.once('close', onClose);
    opts.signal.addEventListener('abort', onAbort, { once: true });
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

function writeWithTimeout(sock: NasMirrorSocket, data: Buffer, timeoutMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    if (sock.destroyed || !sock.writable) {
      reject(new Error('SOCKET_NOT_WRITABLE'));
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      sock.off('error', onError);
      sock.off('close', onClose);
    };
    const done = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onError = (e: unknown) => done(e instanceof Error ? e : new Error('SOCKET_ERROR'));
    const onClose = () => done(new Error('SOCKET_CLOSED'));
    const onAbort = () => done(new Error('ABORTED'));
    const timer = setTimeout(() => done(new Error('TIMEOUT')), timeoutMs);

    sock.once('error', onError);
    sock.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    sock.write(data, (err) => done(err ?? undefined));
  });
}

/** 封裝成 RFC 6587 octet-counting 格式(不改原始內容與 HOSTNAME) */
export function encodeOctetFrame(raw: string): Buffer {
  const payload = Buffer.from(raw, 'utf8');
  const prefix = Buffer.from(`${payload.length} `, 'ascii');
  return Buffer.concat([prefix, payload]);
}

export function createNasMirror(opts: NasMirrorOptions): NasMirror {
  const now = opts.now ?? Date.now;
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const logThrottleMs = opts.logThrottleMs ?? 60_000;
  const connectFn = opts.connectFn ?? defaultTlsConnect;

  const queue: QueuedItem[] = [];
  let queuedBytes = 0;
  let sent = 0;
  let failed = 0;
  let dropped = 0;
  let retried = 0;
  let pumping = false;
  let closed = false;
  let pumpPromise: Promise<void> | null = null;
  let activeSock: NasMirrorSocket | null = null;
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

  const dropSocket = () => {
    if (activeSock) {
      activeSock.destroy();
      activeSock = null;
    }
  };

  const notifyIdle = () => {
    if (!pumping && queue.length === 0) {
      while (drainWaiters.length > 0) drainWaiters.shift()!();
    }
  };

  const ensureSocket = async (): Promise<NasMirrorSocket> => {
    if (activeSock && !activeSock.destroyed && activeSock.writable) {
      return activeSock;
    }
    dropSocket();
    const sock = await connectFn({
      host: opts.host,
      port: opts.port,
      ca: opts.ca,
      timeoutMs: opts.timeoutMs,
      signal: stop.signal,
    });
    sock.once('close', () => {
      if (activeSock === sock) activeSock = null;
    });
    sock.once('error', () => {
      if (activeSock === sock) activeSock = null;
    });
    activeSock = sock;
    return sock;
  };

  const deliver = async (item: QueuedItem): Promise<void> => {
    // 首次 + 最多重試 1 次
    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed) return;
      try {
        const sock = await ensureSocket();
        await writeWithTimeout(sock, item.frame, opts.timeoutMs, stop.signal);
        sent++;
        return;
      } catch (e) {
        dropSocket();
        if (closed) return;
        const code = (e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? 'ERROR';
        if (attempt === 0) {
          retried++;
          await waitAbortable(retryDelayMs, stop.signal);
          continue;
        }
        failed++;
        warn(`send:${code}`, 'NAS 轉送到測試區失敗', {
          host: item.host,
          code,
          attempts: attempt + 1,
          failed,
        });
        return;
      }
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
      const frame = encodeOctetFrame(item.raw);
      const bytes = frame.length;
      if (queue.length >= opts.queueMaxItems || queuedBytes + bytes > opts.queueMaxBytes) {
        dropped++;
        warn('queue:full', 'NAS 轉送佇列已滿,丟棄此筆(不影響正式區接收)', {
          host: item.host,
          queuedItems: queue.length,
          queuedBytes,
          dropped,
        });
        return false;
      }
      queue.push({ ...item, frame, bytes });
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
      dropSocket();
      if (pumpPromise) await pumpPromise.catch(() => undefined);
      notifyIdle();
    },
  };
}
