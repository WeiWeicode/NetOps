/**
 * netops-nas-receiver TCP / TLS Syslog 伺服器(NS-5;docs/NAS-SYSLOG-PLAN.md §3、§4.1、§7.5、ARCHITECTURE D53):
 *   - 僅做切訊息、驗主機名稱白名單、量大小、分流、寫 Redis、選用轉送測試區
 *   - 不做來源 IP 白名單(Windows portproxy 會遺失來源 IP,來源限制由主機防火牆做)
 *   - M2: 所有丟棄計數與連線數在記憶體累加,由計時器每 2 秒批次寫回 Redis,不讓異常連線打爆 Redis 或撐爆記憶體;
 *         單一連線異常筆數過高或 octet 長度前綴錯誤(建議 1)時直接 destroy 斷線
 *   - 建議 2: 速率上限採「單一連線」與「全域」兩層 1 秒視窗
 *   - 建議 3: 閒置逾時以「未產生任何完整訊息」為準,防止慢速 1-byte 佔位
 *   - 容器日誌絕不印出 Syslog 訊息內容與非白名單主機名稱,只印計數與錯誤碼
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import type {
  NasGlobalDropReason,
  NasHostBackpressureDelta,
  NasHostDropReason,
  NasReceiverRedis,
  NasStreamKind,
} from '../infra/redis/nas-receiver.js';
import { DEFAULT_BACKPRESSURE_MAX_PAUSE_MS, type NasReceiverConfig } from './config.js';
import { SyslogFramer } from './framer.js';
import { maskNasRaw } from './mask.js';
import type { Log, NasMirror } from './mirror.js';
import { classifyNasStream, parseSyslogHeader } from './syslog.js';

export const DEFAULT_STATUS_FLUSH_INTERVAL_MS = 2000;
/** 單一連線累計異常(格式錯誤或非白名單)達此門檻且比例 > 80% 時主動斷線(M2) */
const BAD_CONN_MIN_ERRORS = 20;
const BAD_CONN_ERROR_RATIO = 0.8;

export interface NasReceiverCounters {
  received: number;
  receivedEvents: number;
  receivedFiles: number;
  truncated: number;
  /** NS-5b: 寫入 Redis 與轉送前完成權杖遮罩的筆數(僅記憶體計數,不新增 Redis 鍵) */
  masked: number;
  droppedUnallowedHost: number;
  droppedMalformed: number;
  droppedRateLimited: number;
  droppedBackpressureTimeout: number;
  droppedRedisError: number;
  backpressurePauses: number;
  rejectedConnections: number;
  tlsErrors: number;
  activeConnections: number;
}

export interface NasReceiverServer {
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
  counters(): NasReceiverCounters;
  /** 等待進行中的 Redis 寫入完成並立即沖洗一次記憶體丟棄/連線計數(測試與優雅關閉用) */
  flushPending(): Promise<void>;
}

export interface NasReceiverServerDeps {
  config: NasReceiverConfig;
  redis: NasReceiverRedis;
  log: Log;
  mirror?: NasMirror | null;
  now?: () => number;
  logThrottleMs?: number;
  /** 丟棄計數與連線數批次寫回 Redis 的間隔毫秒(預設 2000;M2) */
  statusFlushIntervalMs?: number;
}

interface PendingHostDelta {
  rateLimited: number;
  redisError: number;
  backpressureTimeout: number;
  lastDroppedAt: string | null;
}

interface QueuedFrame {
  canonicalHost: string;
  stream: NasStreamKind;
  safeRaw: string;
  wasMasked: boolean;
  truncated: boolean;
}

interface SocketBackpressureCtrl {
  drain(): void;
  hasPending(): boolean;
  hasPendingFrames(): boolean;
  cancel(): void;
  checkpointPausedMs(nowMs: number): void;
}

export function createNasReceiverServer(deps: NasReceiverServerDeps): NasReceiverServer {
  const { config, redis, log } = deps;
  const mirror = deps.mirror ?? null;
  const now = deps.now ?? Date.now;
  const logThrottleMs = deps.logThrottleMs ?? 60_000;
  const statusFlushIntervalMs = deps.statusFlushIntervalMs ?? DEFAULT_STATUS_FLUSH_INTERVAL_MS;

  const activeSockets = new Set<net.Socket>();
  const socketCtrls = new Set<SocketBackpressureCtrl>();
  const pendingWrites = new Set<Promise<void>>();
  /** N1: 記錄 TLS 握手階段的 rawSocket 計時器,於握手完成(secureConnection)或關閉時清除 */
  const handshakeTimers = new WeakMap<net.Socket, ReturnType<typeof setTimeout>>();
  const backpressureMaxPauseMs = config.backpressureMaxPauseMs ?? DEFAULT_BACKPRESSURE_MAX_PAUSE_MS;
  let inflightRedis = 0;
  let serverClosing = false;

  // M2: 記憶體累加器(全域丟棄、各白名單主機丟棄、連線數與背壓暫停狀態),定時批次寫回 Redis
  const pendingGlobalDrops: Record<NasGlobalDropReason, number> = {
    unallowedHost: 0,
    malformed: 0,
    connLimit: 0,
    tlsError: 0,
    rateLimited: 0,
    redisError: 0,
  };
  let pendingGlobalLastDroppedAt: string | null = null;
  let globalStatusDirty = false;

  const pendingHostDrops = new Map<string, PendingHostDelta>();
  const hostConnections = new Map<string, number>();
  const dirtyHostConnections = new Set<string>();
  const hostPausedSockets = new Map<string, Set<net.Socket>>();
  const pendingHostPausedMs = new Map<string, number>();
  const dirtyHostBackpressure = new Set<string>();
  let flushingStatus = false;

  // 全域每秒速率視窗(固定 1 秒視窗)
  let globalRateSec = 0;
  let globalRateCount = 0;

  const stats: NasReceiverCounters = {
    received: 0,
    receivedEvents: 0,
    receivedFiles: 0,
    truncated: 0,
    masked: 0,
    droppedUnallowedHost: 0,
    droppedMalformed: 0,
    droppedRateLimited: 0,
    droppedBackpressureTimeout: 0,
    droppedRedisError: 0,
    backpressurePauses: 0,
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

  const addGlobalDrop = (reason: NasGlobalDropReason, tsIso: string) => {
    pendingGlobalDrops[reason]++;
    pendingGlobalLastDroppedAt = tsIso;
    globalStatusDirty = true;
  };

  const addHostDrop = (allowedHost: string, reason: NasHostDropReason, tsIso: string) => {
    let cur = pendingHostDrops.get(allowedHost);
    if (!cur) {
      cur = { rateLimited: 0, redisError: 0, backpressureTimeout: 0, lastDroppedAt: null };
      pendingHostDrops.set(allowedHost, cur);
    }
    cur[reason]++;
    cur.lastDroppedAt = tsIso;
  };

  const addHostPausedMs = (allowedHost: string, ms: number) => {
    if (ms <= 0) return;
    pendingHostPausedMs.set(allowedHost, (pendingHostPausedMs.get(allowedHost) ?? 0) + ms);
    dirtyHostBackpressure.add(allowedHost);
  };

  const markHostSocketPaused = (allowedHost: string, socket: net.Socket, paused: boolean) => {
    let set = hostPausedSockets.get(allowedHost);
    if (paused) {
      if (!set) {
        set = new Set<net.Socket>();
        hostPausedSockets.set(allowedHost, set);
      }
      if (!set.has(socket)) {
        set.add(socket);
        dirtyHostBackpressure.add(allowedHost);
      }
    } else if (set?.delete(socket)) {
      dirtyHostBackpressure.add(allowedHost);
    }
  };

  const flushStatusToRedis = async (): Promise<void> => {
    if (flushingStatus) return;
    flushingStatus = true;
    try {
      // 先結算目前仍暫停中的背壓秒數
      const flushNowMs = now();
      for (const ctrl of socketCtrls) {
        ctrl.checkpointPausedMs(flushNowMs);
      }

      // 1. 沖洗全域丟棄與連線數
      if (globalStatusDirty) {
        const snapshot: Record<NasGlobalDropReason, number> = { ...pendingGlobalDrops };
        const lastAt = pendingGlobalLastDroppedAt;
        const activeConns = activeSockets.size;
        for (const k of Object.keys(pendingGlobalDrops) as NasGlobalDropReason[]) {
          pendingGlobalDrops[k] = 0;
        }
        pendingGlobalLastDroppedAt = null;
        globalStatusDirty = false;
        try {
          await redis.flushGlobalStatus(snapshot, lastAt, activeConns);
        } catch (e) {
          // 失敗則加回記憶體等待下次重試(純數值,不增記憶體)
          for (const k of Object.keys(snapshot) as NasGlobalDropReason[]) {
            pendingGlobalDrops[k] += snapshot[k];
          }
          if (lastAt && !pendingGlobalLastDroppedAt) pendingGlobalLastDroppedAt = lastAt;
          globalStatusDirty = true;
          warn('redis:flush:global', '批次寫入 Redis 全域狀態失敗', {
            code: (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR',
          });
        }
      }

      // 2. 沖洗白名單主機的丟棄計數、連線數與背壓暫停狀態
      const hostsToFlush = new Set<string>([
        ...pendingHostDrops.keys(),
        ...dirtyHostConnections,
        ...dirtyHostBackpressure,
        ...pendingHostPausedMs.keys(),
      ]);
      for (const h of hostsToFlush) {
        const delta = pendingHostDrops.get(h);
        const connDirty = dirtyHostConnections.has(h);
        const connVal = connDirty ? (hostConnections.get(h) ?? 0) : null;
        const snapDelta: Partial<Record<NasHostDropReason, number>> = delta
          ? {
              rateLimited: delta.rateLimited,
              redisError: delta.redisError,
              backpressureTimeout: delta.backpressureTimeout,
            }
          : {};
        const lastAt = delta?.lastDroppedAt ?? null;
        const bpDirty = dirtyHostBackpressure.has(h) || pendingHostPausedMs.has(h);
        const pausedMsDelta = pendingHostPausedMs.get(h) ?? 0;
        const bpSnap: NasHostBackpressureDelta | null = bpDirty
          ? { paused: (hostPausedSockets.get(h)?.size ?? 0) > 0, pausedMsDelta }
          : null;
        pendingHostDrops.delete(h);
        dirtyHostConnections.delete(h);
        dirtyHostBackpressure.delete(h);
        pendingHostPausedMs.delete(h);
        try {
          await redis.flushHostStatus(h, snapDelta, lastAt, connVal, bpSnap);
        } catch (e) {
          if (snapDelta.rateLimited || snapDelta.redisError || snapDelta.backpressureTimeout) {
            const cur = pendingHostDrops.get(h) ?? {
              rateLimited: 0,
              redisError: 0,
              backpressureTimeout: 0,
              lastDroppedAt: null,
            };
            cur.rateLimited += snapDelta.rateLimited ?? 0;
            cur.redisError += snapDelta.redisError ?? 0;
            cur.backpressureTimeout += snapDelta.backpressureTimeout ?? 0;
            if (lastAt && !cur.lastDroppedAt) cur.lastDroppedAt = lastAt;
            pendingHostDrops.set(h, cur);
          }
          if (connDirty) dirtyHostConnections.add(h);
          if (bpDirty) {
            dirtyHostBackpressure.add(h);
            if (pausedMsDelta > 0) addHostPausedMs(h, pausedMsDelta);
          }
          warn('redis:flush:host', '批次寫入 Redis 主機狀態失敗', {
            host: h,
            code: (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR',
          });
        }
      }

      // 3. 建議 5: 同步正式區轉送統計到固定鍵 netops:nas:status:_mirror
      if (mirror) {
        const ms = mirror.stats();
        try {
          await redis.writeMirrorStats({
            ...ms,
            updatedAt: new Date(now()).toISOString(),
          });
        } catch (e) {
          warn('redis:flush:mirror', '寫入 Redis 轉送統計失敗', {
            code: (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR',
          });
        }
      }
    } finally {
      flushingStatus = false;
    }
  };

  const flushTimer = setInterval(() => {
    void flushStatusToRedis();
  }, statusFlushIntervalMs);
  flushTimer.unref();

  const resumeIfReady = () => {
    if (serverClosing) return;
    if (inflightRedis < config.redisMaxInflight) {
      for (const ctrl of socketCtrls) {
        if (ctrl.hasPending()) ctrl.drain();
      }
    }
  };

  const canTakeGlobalRate = (nowMs: number): boolean => {
    const sec = Math.floor(nowMs / 1000);
    if (sec !== globalRateSec) {
      globalRateSec = sec;
      globalRateCount = 0;
    }
    return globalRateCount < config.maxMessagesPerSec;
  };

  const takeGlobalRate = (nowMs: number) => {
    const sec = Math.floor(nowMs / 1000);
    if (sec !== globalRateSec) {
      globalRateSec = sec;
      globalRateCount = 0;
    }
    globalRateCount++;
  };

  const handleSocket = (socket: net.Socket) => {
    // N1: 握手完成進入已連線狀態,清除 rawSocket 的握手逾時計時器(_parent 為 Node TLSSocket 內部屬性,用於取得底層 net.Socket)
    const rawParent = (socket as tls.TLSSocket & { _parent?: net.Socket })._parent;
    if (rawParent) {
      const hsTimer = handshakeTimers.get(rawParent);
      if (hsTimer) {
        clearTimeout(hsTimer);
        handshakeTimers.delete(rawParent);
      }
    }
    if (activeSockets.size >= config.maxConnections) {
      stats.rejectedConnections++;
      warn('conn:limit', '已達同時連線數上限,拒絕新連線', {
        maxConnections: config.maxConnections,
        rejectedConnections: stats.rejectedConnections,
      });
      addGlobalDrop('connLimit', new Date(now()).toISOString());
      socket.destroy();
      return;
    }

    activeSockets.add(socket);
    stats.activeConnections = activeSockets.size;
    globalStatusDirty = true;

    const seenHosts = new Set<string>();
    // 建議 2: 單一連線每秒速率視窗
    let connRateSec = 0;
    let connRateCount = 0;
    // M2: 單一連線異常比例防護
    let connBad = 0;
    let connGood = 0;
    // A1: 白名單主機背壓佇列與暫停追蹤(一個 TCP chunk 可能含數百筆分框,暫停 socket 後逐筆依速率/inflight 釋放)
    const pendingFrames: QueuedFrame[] = [];
    let pendingHead = 0;
    let socketEnded = false;
    let socketClosedAbruptly = false;
    let isBackpressured = false;
    let pauseStartedAt = 0;
    let pauseCheckpointAt = 0;
    let pausedHost: string | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const pendingCount = () => pendingFrames.length - pendingHead;
    const shiftFrame = (): QueuedFrame | undefined => {
      if (pendingHead >= pendingFrames.length) return undefined;
      const item = pendingFrames[pendingHead]!;
      pendingHead++;
      if (pendingHead >= pendingFrames.length) {
        pendingFrames.length = 0;
        pendingHead = 0;
      } else if (pendingHead >= 256 && pendingHead * 2 >= pendingFrames.length) {
        pendingFrames.splice(0, pendingHead);
        pendingHead = 0;
      }
      return item;
    };

    const canTakeConnRate = (nowMs: number): boolean => {
      const sec = Math.floor(nowMs / 1000);
      if (sec !== connRateSec) {
        connRateSec = sec;
        connRateCount = 0;
      }
      return connRateCount < config.maxMessagesPerConnPerSec;
    };

    const takeConnRate = (nowMs: number) => {
      const sec = Math.floor(nowMs / 1000);
      if (sec !== connRateSec) {
        connRateSec = sec;
        connRateCount = 0;
      }
      connRateCount++;
    };

    const clearDrainTimer = () => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    };

    const exitBackpressure = (nowMs: number) => {
      if (!isBackpressured) return;
      if (pausedHost) {
        addHostPausedMs(pausedHost, Math.max(0, nowMs - pauseCheckpointAt));
        markHostSocketPaused(pausedHost, socket, false);
      }
      isBackpressured = false;
      pauseStartedAt = 0;
      pauseCheckpointAt = 0;
      pausedHost = null;
      clearDrainTimer();
      if (!socket.destroyed && !socketEnded) {
        socket.resume();
      }
    };

    const enterBackpressure = (host: string, nowMs: number, waitMs: number) => {
      if (!isBackpressured) {
        isBackpressured = true;
        pauseStartedAt = nowMs;
        pauseCheckpointAt = nowMs;
        pausedHost = host;
        stats.backpressurePauses++;
        markHostSocketPaused(host, socket, true);
        if (!socket.destroyed && !socketEnded) {
          socket.pause();
        }
        warn('backpressure:pause', '白名單主機超過速率或 Redis 寫入上限,暫停讀取(背壓)', {
          host,
          inflightRedis,
          maxMessagesPerSec: config.maxMessagesPerSec,
          maxMessagesPerConnPerSec: config.maxMessagesPerConnPerSec,
          backpressurePauses: stats.backpressurePauses,
        });
      }
      if (!drainTimer && !serverClosing && !socketClosedAbruptly) {
        const delay = Math.max(10, Math.min(waitMs, 50));
        drainTimer = setTimeout(() => {
          drainTimer = null;
          drainQueue();
        }, delay);
        drainTimer.unref();
      }
    };

    const dispatchFrame = (frame: QueuedFrame, tsMs: number) => {
      const tsIso = new Date(tsMs).toISOString();
      inflightRedis++;
      const op = redis
        .writeMessage({
          stream: frame.stream,
          host: frame.canonicalHost,
          receivedAt: tsIso,
          raw: frame.safeRaw,
          truncated: frame.truncated,
          nowMs: tsMs,
        })
        .then(() => {
          stats.received++;
          if (frame.stream === 'files') stats.receivedFiles++;
          else stats.receivedEvents++;
          if (frame.truncated) stats.truncated++;
          if (frame.wasMasked) stats.masked++;
          // 僅在寫入 Redis 成功後放入背景轉送佇列(D52 / NQ3 ②;送出已遮罩內容)
          if (mirror) {
            mirror.enqueue({ host: frame.canonicalHost, raw: frame.safeRaw });
          }
        })
        .catch((e) => {
          stats.droppedRedisError++;
          addHostDrop(frame.canonicalHost, 'redisError', tsIso);
          const code = (e as NodeJS.ErrnoException)?.code ?? 'REDIS_ERROR';
          warn('redis:write', '寫入 Redis 失敗,訊息已丟棄', {
            host: frame.canonicalHost,
            code,
            droppedRedisError: stats.droppedRedisError,
          });
        })
        .finally(() => {
          inflightRedis = Math.max(0, inflightRedis - 1);
          resumeIfReady();
        });

      pendingWrites.add(op);
      void op.finally(() => pendingWrites.delete(op));
    };

    const drainQueue = () => {
      if (serverClosing || socketClosedAbruptly) return;
      while (pendingCount() > 0) {
        const tsMs = now();
        const tsIso = new Date(tsMs).toISOString();
        const head = pendingFrames[pendingHead]!;

        const connOk = canTakeConnRate(tsMs);
        const globalOk = connOk ? canTakeGlobalRate(tsMs) : false;
        const inflightOk = inflightRedis < config.redisMaxInflight;

        if (connOk && globalOk && inflightOk) {
          takeConnRate(tsMs);
          takeGlobalRate(tsMs);
          shiftFrame();
          armFrameIdleTimer();
          dispatchFrame(head, tsMs);
          continue;
        }

        // 背壓暫停逾時: 單次連續暫停超過設定值(預設 30 秒)才退回丟棄,防止無限累積撐爆記憶體
        if (isBackpressured && tsMs - pauseStartedAt >= backpressureMaxPauseMs) {
          shiftFrame();
          stats.droppedBackpressureTimeout++;
          addHostDrop(head.canonicalHost, 'backpressureTimeout', tsIso);
          warn('backpressure:timeout', '白名單主機背壓暫停超過上限,退回丟棄訊息保護記憶體', {
            host: head.canonicalHost,
            backpressureMaxPauseMs,
            inflightRedis,
            droppedBackpressureTimeout: stats.droppedBackpressureTimeout,
          });
          continue;
        }

        // 尚未逾時: 暫停讀取該白名單 socket,待下一個速率視窗或 Redis 寫入釋放再續送
        const waitMs = !inflightOk ? 20 : Math.max(10, 1000 - (tsMs % 1000));
        enterBackpressure(head.canonicalHost, tsMs, waitMs);
        return;
      }

      // 佇列已清空: 優雅結束的連線直接結束背壓狀態;否則在寫入量低於恢復門檻且有速率額度時恢復讀取
      // 若已進入背壓逾時退回模式(>= backpressureMaxPauseMs),恢復 socket 讀取讓後續封包得以進入判定(恢復則接收、仍超限則退回丟棄),不讓 TCP 永久停滯
      if (isBackpressured) {
        const tsMs = now();
        const resumeThreshold = Math.max(0, Math.floor(config.redisMaxInflight / 2));
        if (socketEnded || (inflightRedis <= resumeThreshold && canTakeConnRate(tsMs) && canTakeGlobalRate(tsMs))) {
          exitBackpressure(tsMs);
        } else if (tsMs - pauseStartedAt >= backpressureMaxPauseMs) {
          if (!socket.destroyed && !socketEnded) {
            socket.resume();
          }
          if (!drainTimer && !serverClosing && !socketClosedAbruptly) {
            drainTimer = setTimeout(() => {
              drainTimer = null;
              drainQueue();
            }, 20);
            drainTimer.unref();
          }
        } else if (!drainTimer && !serverClosing && !socketClosedAbruptly) {
          drainTimer = setTimeout(() => {
            drainTimer = null;
            drainQueue();
          }, 20);
          drainTimer.unref();
        }
      }
      if (socketEnded && pendingCount() === 0) {
        socketCtrls.delete(ctrl);
      }
    };

    const ctrl: SocketBackpressureCtrl = {
      drain: drainQueue,
      hasPending: () => pendingCount() > 0 || isBackpressured,
      hasPendingFrames: () => pendingCount() > 0,
      cancel: () => {
        socketClosedAbruptly = true;
        clearDrainTimer();
        pendingFrames.length = 0;
        pendingHead = 0;
        exitBackpressure(now());
        socketCtrls.delete(ctrl);
      },
      checkpointPausedMs: (nowMs: number) => {
        if (!isBackpressured || !pausedHost) return;
        const delta = Math.max(0, nowMs - pauseCheckpointAt);
        if (delta > 0) {
          addHostPausedMs(pausedHost, delta);
          pauseCheckpointAt = nowMs;
        }
      },
    };
    socketCtrls.add(ctrl);

    const checkBadConnection = () => {
      const total = connBad + connGood;
      if (connBad >= BAD_CONN_MIN_ERRORS && connBad / total > BAD_CONN_ERROR_RATIO) {
        warn('conn:badRatio', '單一連線異常訊息比例過高,主動斷開連線', {
          connBad,
          total,
        });
        socket.destroy();
      }
    };

    // 建議 3: 閒置計時器以「未產生任何完整訊息」為準,擋住每 4 分鐘送 1 byte 的慢速佔位
    let frameIdleTimer: ReturnType<typeof setTimeout> | null = null;
    const armFrameIdleTimer = () => {
      if (frameIdleTimer) clearTimeout(frameIdleTimer);
      frameIdleTimer = setTimeout(() => {
        // A1: 白名單主機背壓暫停中不視為閒置佔位,重新續時計時器
        if (isBackpressured) {
          armFrameIdleTimer();
          return;
        }
        warn('conn:idle', '連線逾時未產生任何完整訊息,主動關閉以釋放名額', {
          idleTimeoutMs: config.idleTimeoutMs,
          activeConnections: activeSockets.size,
        });
        socket.destroy();
      }, config.idleTimeoutMs);
      frameIdleTimer.unref();
    };
    armFrameIdleTimer();

    const framer = new SyslogFramer({
      maxMessageBytes: config.maxMessageBytes,
      onMalformed: ({ fatal }) => {
        if (socket.destroyed) return;
        stats.droppedMalformed++;
        connBad++;
        addGlobalDrop('malformed', new Date(now()).toISOString());
        warn('frame:malformed', '收到格式錯誤的 Syslog 分框,已丟棄', {
          droppedMalformed: stats.droppedMalformed,
          fatal,
        });
        // 建議 1: octet 長度前綴損毀直接關閉連線,讓傳送端重連後重新對齊
        if (fatal) {
          socket.destroy();
          return;
        }
        checkBadConnection();
      },
      onFrame: ({ raw, truncated }) => {
        // B3: 若同一個 chunk 前段已觸發 socket.destroy(),不再處理剩餘資料或寫進 Redis
        if (socket.destroyed) return;
        // 收到完整分框才重設閒置計時器(建議 3)
        armFrameIdleTimer();

        const tsMs = now();
        const tsIso = new Date(tsMs).toISOString();
        const parsed = parseSyslogHeader(raw);
        if (!parsed) {
          stats.droppedMalformed++;
          connBad++;
          addGlobalDrop('malformed', tsIso);
          warn('syslog:malformed', '無法解析 Syslog 標頭或缺少 HOSTNAME,已丟棄', {
            droppedMalformed: stats.droppedMalformed,
          });
          checkBadConnection();
          return;
        }

        const canonicalHost = config.allowedHosts.get(parsed.hostname.toLowerCase());
        if (!canonicalHost) {
          stats.droppedUnallowedHost++;
          connBad++;
          // 安全規則:絕不印出攻擊者可控的主機名稱,也絕不用它組 Redis 鍵
          addGlobalDrop('unallowedHost', tsIso);
          warn('host:unallowed', '收到不在白名單的主機訊息,已丟棄', {
            droppedUnallowedHost: stats.droppedUnallowedHost,
          });
          checkBadConnection();
          return;
        }

        connGood++;
        if (!seenHosts.has(canonicalHost)) {
          seenHosts.add(canonicalHost);
          hostConnections.set(canonicalHost, (hostConnections.get(canonicalHost) ?? 0) + 1);
          dirtyHostConnections.add(canonicalHost);
        }

        const stream = classifyNasStream(parsed);
        // NS-5b(NQ19): 寫入 Redis 與轉送測試區前遮罩 DSM 登入成功(0x0014)的 arg_5 權杖;兩邊共用同一份已遮罩內容
        const safeRaw = maskNasRaw(raw);
        const wasMasked = safeRaw !== raw;

        // A1: 白名單主機改採背壓(socket.pause() + 佇列排程釋放),不直接限速丟棄;僅背壓逾時才退回丟棄
        pendingFrames.push({ canonicalHost, stream, safeRaw, wasMasked, truncated });
        drainQueue();
      },
    });

    socket.on('data', (chunk: Buffer) => {
      framer.push(chunk);
    });

    socket.on('end', () => {
      socketEnded = true;
      framer.flush();
      drainQueue();
    });

    socket.on('error', (err: NodeJS.ErrnoException) => {
      warn('socket:error', '連線錯誤', { code: err.code ?? 'SOCKET_ERROR' });
    });

    socket.on('close', () => {
      if (frameIdleTimer) {
        clearTimeout(frameIdleTimer);
        frameIdleTimer = null;
      }
      activeSockets.delete(socket);
      stats.activeConnections = activeSockets.size;
      globalStatusDirty = true;
      for (const h of seenHosts) {
        const nextVal = Math.max(0, (hostConnections.get(h) ?? 1) - 1);
        hostConnections.set(h, nextVal);
        dirtyHostConnections.add(h);
      }
      seenHosts.clear();
      // 若為優雅結束(end)且佇列仍有最後一個 TCP chunk 的白名單分框,保留 drainQueue 寫完不遺漏;強制 destroy 則立即放棄
      if (!socketEnded || pendingCount() === 0 || serverClosing) {
        ctrl.cancel();
      }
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
    tlsServer.on('tlsClientError', (err: NodeJS.ErrnoException, tlsSocket?: tls.TLSSocket) => {
      if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
      stats.tlsErrors++;
      addGlobalDrop('tlsError', new Date(now()).toISOString());
      warn('tls:clientError', 'TLS 握手或加密連線失敗(可能為明文連線或憑證不符)', {
        code: err.code ?? 'TLS_ERROR',
        tlsErrors: stats.tlsErrors,
      });
    });
    // N1 雙保險: Node 內建 handshakeTimeout 不會關閉「完全不送 ClientHello」的 TCP 連線;
    //   改用 WeakMap + setTimeout 追蹤 rawSocket,於握手完成(handleSocket 透過 _parent)或關閉時清除,避免影響已握手連線的閒置逾時
    tlsServer.on('connection', (rawSocket: net.Socket) => {
      const hsTimer = setTimeout(() => {
        handshakeTimers.delete(rawSocket);
        if (!rawSocket.destroyed) {
          stats.tlsErrors++;
          addGlobalDrop('tlsError', new Date(now()).toISOString());
          rawSocket.destroy();
        }
      }, config.tlsHandshakeTimeoutMs);
      hsTimer.unref();
      handshakeTimers.set(rawSocket, hsTimer);
      rawSocket.once('close', () => {
        const t = handshakeTimers.get(rawSocket);
        if (t) {
          clearTimeout(t);
          handshakeTimers.delete(rawSocket);
        }
      });
    });
    server = tlsServer;
  } else {
    server = net.createServer(handleSocket);
  }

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
      serverClosing = true;
      clearInterval(flushTimer);
      for (const ctrl of [...socketCtrls]) {
        ctrl.cancel();
      }
      for (const s of activeSockets) {
        s.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await this.flushPending();
    },

    counters() {
      return { ...stats };
    },

    async flushPending() {
      // 等待白名單優雅關閉連線的剩餘背壓佇列排空(serverClosing 時不等待)
      if (!serverClosing) {
        while ([...socketCtrls].some((c) => c.hasPendingFrames())) {
          for (const c of [...socketCtrls]) c.drain();
          if (![...socketCtrls].some((c) => c.hasPendingFrames())) break;
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
      }
      await flushStatusToRedis();
    },
  };
}
