/**
 * netops-nas-receiver TCP / TLS Syslog 伺服器(NS-5;docs/NAS-SYSLOG-PLAN.md §3、§4.1、§7.5、ARCHITECTURE D53):
 *   - 僅做切訊息、驗主機名稱白名單、量大小、分流、寫 Redis、選用轉送測試區
 *   - 不做來源 IP 白名單(Windows portproxy 會遺失來源 IP,來源限制由主機防火牆做)
 *   - 容器日誌絕不印出 Syslog 訊息內容與非白名單主機名稱,只印計數與錯誤碼
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { NasReceiverRedis } from '../infra/redis/nas-receiver.js';
import type { NasReceiverConfig } from './config.js';
import { SyslogFramer } from './framer.js';
import type { Log, NasMirror } from './mirror.js';
import { classifyNasStream, parseSyslogHeader } from './syslog.js';

export interface NasReceiverCounters {
  received: number;
  receivedEvents: number;
  receivedFiles: number;
  truncated: number;
  droppedUnallowedHost: number;
  droppedMalformed: number;
  droppedRateLimited: number;
  droppedRedisError: number;
  rejectedConnections: number;
  tlsErrors: number;
  activeConnections: number;
}

export interface NasReceiverServer {
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
  counters(): NasReceiverCounters;
  /** 等待進行中的 Redis 寫入完成(測試與優雅關閉用) */
  flushPending(): Promise<void>;
}

export interface NasReceiverServerDeps {
  config: NasReceiverConfig;
  redis: NasReceiverRedis;
  log: Log;
  mirror?: NasMirror | null;
  now?: () => number;
  logThrottleMs?: number;
}

export function createNasReceiverServer(deps: NasReceiverServerDeps): NasReceiverServer {
  const { config, redis, log } = deps;
  const mirror = deps.mirror ?? null;
  const now = deps.now ?? Date.now;
  const logThrottleMs = deps.logThrottleMs ?? 60_000;

  const activeSockets = new Set<net.Socket>();
  const pausedSockets = new Set<net.Socket>();
  const pendingOps = new Set<Promise<void>>();
  let inflightRedis = 0;

  // 每秒速率視窗(固定 1 秒視窗)
  let rateWindowSec = 0;
  let rateWindowCount = 0;

  const stats: NasReceiverCounters = {
    received: 0,
    receivedEvents: 0,
    receivedFiles: 0,
    truncated: 0,
    droppedUnallowedHost: 0,
    droppedMalformed: 0,
    droppedRateLimited: 0,
    droppedRedisError: 0,
    rejectedConnections: 0,
    tlsErrors: 0,
    activeConnections: 0,
  };

  const lastWarn = new Map<string, { at: number; skipped: number }>();
  const warn = (key: string, msg: string, extra: Record<string, unknown>) => {
    const t = now();
    const prev = lastWarn.get(key);
    if (prev && t - prev.at < logThrottleMs) {
      prev.skipped++;
      return;
    }
    lastWarn.set(key, { at: t, skipped: 0 });
    log('warn', msg, { ...extra, ...(prev?.skipped ? { skippedSimilar: prev.skipped } : {}) });
  };

  const trackOp = (p: Promise<void>) => {
    pendingOps.add(p);
    void p.finally(() => pendingOps.delete(p));
  };

  const fireAndForget = (p: Promise<unknown>, warnKey: string) => {
    trackOp(
      p
        .then(() => undefined)
        .catch((e) => {
          const code = (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR';
          warn(warnKey, 'Redis 狀態更新失敗', { code });
        }),
    );
  };

  const resumeIfReady = () => {
    const resumeThreshold = Math.max(0, Math.floor(config.redisMaxInflight / 2));
    if (inflightRedis <= resumeThreshold && pausedSockets.size > 0) {
      for (const s of pausedSockets) {
        if (!s.destroyed) s.resume();
      }
      pausedSockets.clear();
    }
  };

  const allowRate = (nowMs: number): boolean => {
    const sec = Math.floor(nowMs / 1000);
    if (sec !== rateWindowSec) {
      rateWindowSec = sec;
      rateWindowCount = 0;
    }
    if (rateWindowCount >= config.maxMessagesPerSec) {
      return false;
    }
    rateWindowCount++;
    return true;
  };

  const handleSocket = (socket: net.Socket) => {
    if (activeSockets.size >= config.maxConnections) {
      stats.rejectedConnections++;
      warn('conn:limit', '已達同時連線數上限,拒絕新連線', {
        maxConnections: config.maxConnections,
        rejectedConnections: stats.rejectedConnections,
      });
      fireAndForget(redis.recordGlobalDrop('connLimit', new Date(now()).toISOString()), 'redis:drop:connLimit');
      socket.destroy();
      return;
    }

    activeSockets.add(socket);
    stats.activeConnections = activeSockets.size;
    fireAndForget(redis.setGlobalConnections(activeSockets.size), 'redis:conn:global');

    // 記錄此連線曾識別出的白名單主機,關閉時扣回該主機連線數
    const seenHosts = new Set<string>();

    socket.setTimeout(config.idleTimeoutMs);
    socket.on('timeout', () => {
      warn('conn:idle', '連線閒置逾時,主動關閉以釋放名額', {
        idleTimeoutMs: config.idleTimeoutMs,
        activeConnections: activeSockets.size,
      });
      socket.destroy();
    });

    const framer = new SyslogFramer({
      maxMessageBytes: config.maxMessageBytes,
      onMalformed: () => {
        stats.droppedMalformed++;
        warn('frame:malformed', '收到格式錯誤的 Syslog 分框,已丟棄', {
          droppedMalformed: stats.droppedMalformed,
        });
        fireAndForget(redis.recordGlobalDrop('malformed', new Date(now()).toISOString()), 'redis:drop:malformed');
      },
      onFrame: ({ raw, truncated }) => {
        const tsMs = now();
        const tsIso = new Date(tsMs).toISOString();
        const parsed = parseSyslogHeader(raw);
        if (!parsed) {
          stats.droppedMalformed++;
          warn('syslog:malformed', '無法解析 Syslog 標頭或缺少 HOSTNAME,已丟棄', {
            droppedMalformed: stats.droppedMalformed,
          });
          fireAndForget(redis.recordGlobalDrop('malformed', tsIso), 'redis:drop:malformed');
          return;
        }

        const canonicalHost = config.allowedHosts.get(parsed.hostname.toLowerCase());
        if (!canonicalHost) {
          stats.droppedUnallowedHost++;
          // 安全規則:絕不印出攻擊者可控的主機名稱,也絕不用它組 Redis 鍵
          warn('host:unallowed', '收到不在白名單的主機訊息,已丟棄', {
            droppedUnallowedHost: stats.droppedUnallowedHost,
          });
          fireAndForget(redis.recordGlobalDrop('unallowedHost', tsIso), 'redis:drop:unallowed');
          return;
        }

        if (!seenHosts.has(canonicalHost)) {
          seenHosts.add(canonicalHost);
          fireAndForget(redis.adjustHostConnections(canonicalHost, 1), 'redis:conn:host');
        }

        if (!allowRate(tsMs)) {
          stats.droppedRateLimited++;
          warn('rate:limit', '超過每秒訊息上限,已丟棄', {
            host: canonicalHost,
            maxMessagesPerSec: config.maxMessagesPerSec,
            droppedRateLimited: stats.droppedRateLimited,
          });
          fireAndForget(redis.recordHostDrop(canonicalHost, 'rateLimited', tsIso), 'redis:drop:rate');
          return;
        }

        // 背壓與記憶體保護:進行中寫入超過硬上限就直接丟棄並計數,不讓記憶體無限成長
        if (inflightRedis >= config.redisMaxInflight * 2) {
          stats.droppedRedisError++;
          warn('redis:overload', 'Redis 寫入積壓達上限,丟棄訊息保護記憶體', {
            host: canonicalHost,
            inflightRedis,
            droppedRedisError: stats.droppedRedisError,
          });
          return;
        }

        const stream = classifyNasStream(parsed);
        inflightRedis++;
        if (inflightRedis >= config.redisMaxInflight && !socket.destroyed) {
          socket.pause();
          pausedSockets.add(socket);
        }

        const op = redis
          .writeMessage({
            stream,
            host: canonicalHost,
            receivedAt: tsIso,
            raw,
            truncated,
            nowMs: tsMs,
          })
          .then(() => {
            stats.received++;
            if (stream === 'files') stats.receivedFiles++;
            else stats.receivedEvents++;
            if (truncated) stats.truncated++;
            // 僅在寫入 Redis 成功後放入背景轉送佇列(D52 / NQ3 ②)
            if (mirror) {
              mirror.enqueue({ host: canonicalHost, raw });
            }
          })
          .catch((e) => {
            stats.droppedRedisError++;
            const code = (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR';
            warn('redis:write', '寫入 Redis 失敗,訊息已丟棄', {
              host: canonicalHost,
              code,
              droppedRedisError: stats.droppedRedisError,
            });
          })
          .finally(() => {
            inflightRedis = Math.max(0, inflightRedis - 1);
            resumeIfReady();
          });

        trackOp(op);
      },
    });

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });

    socket.on('end', () => {
      framer.flush();
    });

    socket.on('error', (err: NodeJS.ErrnoException) => {
      warn('socket:error', '連線錯誤', { code: err.code ?? 'SOCKET_ERROR' });
    });

    socket.on('close', () => {
      activeSockets.delete(socket);
      pausedSockets.delete(socket);
      stats.activeConnections = activeSockets.size;
      fireAndForget(redis.setGlobalConnections(activeSockets.size), 'redis:conn:global');
      for (const h of seenHosts) {
        fireAndForget(redis.adjustHostConnections(h, -1), 'redis:conn:host');
      }
      seenHosts.clear();
    });
  };

  let server: net.Server;
  if (config.tls) {
    const tlsServer = tls.createServer(
      {
        cert: config.tls.cert,
        key: config.tls.key,
        ...(config.tls.clientCa ? { ca: config.tls.clientCa } : {}),
        requestCert: config.tls.requireClientCert,
        rejectUnauthorized: config.tls.requireClientCert,
        handshakeTimeout: config.tlsHandshakeTimeoutMs,
        minVersion: 'TLSv1.2',
      },
      handleSocket,
    );
    tlsServer.on('tlsClientError', (err: NodeJS.ErrnoException) => {
      stats.tlsErrors++;
      warn('tls:clientError', 'TLS 握手或加密連線失敗(可能為明文連線或憑證不符)', {
        code: err.code ?? 'TLS_ERROR',
        tlsErrors: stats.tlsErrors,
      });
      fireAndForget(redis.recordGlobalDrop('tlsError', new Date(now()).toISOString()), 'redis:drop:tls');
    });
    server = tlsServer;
  } else {
    server = net.createServer(handleSocket);
  }

  // 避免尚未完成握手的連線無限累積
  server.maxConnections = Math.max(config.maxConnections * 2, 32);

  server.on('error', (err: NodeJS.ErrnoException) => {
    log('error', '伺服器監聽錯誤', { code: err.code ?? 'SERVER_ERROR' });
  });

  return {
    listen(port, host = '0.0.0.0') {
      return new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      });
    },

    async close() {
      for (const s of activeSockets) {
        s.destroy();
      }
      activeSockets.clear();
      pausedSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await this.flushPending();
    },

    counters() {
      return { ...stats };
    },

    async flushPending() {
      while (pendingOps.size > 0) {
        await Promise.allSettled([...pendingOps]);
      }
    },
  };
}
