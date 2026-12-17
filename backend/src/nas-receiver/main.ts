/**
 * netops-nas-receiver 進入點(NS-5;ARCHITECTURE D53、docs/NAS-SYSLOG-PLAN.md §3):
 * 和 netops-api 同一個映像,Compose 以
 *   command: ["node", "dist/src/nas-receiver/main.js"]
 * 啟動。只收群暉 NAS Syslog(TCP / TLS :51296)、只寫 netops-redis;不連 ClickHouse、不是 Gateway 上游。
 * 健康檢查透過寫入 /tmp/netops-nas-receiver.alive(同 netops-ingest),不對外多開埠。
 */
import { writeFileSync } from 'node:fs';
import { connectNasReceiverRedis, type NasReceiverRedis } from '../infra/redis/nas-receiver.js';
import { loadNasReceiverConfig, NAS_RECEIVER_PORT, type NasReceiverConfig } from './config.js';
import { createNasMirror, type Log } from './mirror.js';
import { createNasReceiverServer, type NasReceiverCounters } from './server.js';

export const ALIVE_FILE = '/tmp/netops-nas-receiver.alive';
const ALIVE_INTERVAL_MS = 10_000;
const REDIS_READY_TIMEOUT_MS = 10_000;

const defaultLog: Log = (level, msg, extra = {}) =>
  // 一行 JSON(同 netops-ad-receiver / netops-ingest);絕不含訊息內容與私鑰
  console.log(JSON.stringify({ level, time: new Date().toISOString(), service: 'netops-nas-receiver', msg, ...extra }));

function touchAlive(aliveFile: string): void {
  try {
    writeFileSync(aliveFile, `${Date.now()}\n`);
  } catch {
    // /tmp 不可寫時讓 Docker healthcheck 失敗
  }
}

export interface StartNasReceiverOptions {
  config?: NasReceiverConfig;
  redis?: NasReceiverRedis;
  port?: number;
  host?: string;
  aliveFile?: string;
  aliveIntervalMs?: number;
  redisReadyTimeoutMs?: number;
  statusFlushIntervalMs?: number;
  log?: Log;
}

export interface RunningNasReceiver {
  port: number;
  counters(): NasReceiverCounters;
  stop(): Promise<void>;
}

/**
 * 可測試的啟動流程(M1):
 *   1. 載入設定與連線 Redis
 *   2. 等待 Redis ready 事件(含逾時)後才 ping,避免 enableOfflineQueue: false 立即 reject 造成重啟迴圈
 *   2b. 把白名單主機殘留的背壓 paused 旗標寫回 0(失敗只記警告)
 *   3. 啟動 TCP / TLS 伺服器與存活檔定時更新
 *   4. 提供冪等 stop(),防止同時收到 SIGTERM / SIGINT 重入
 */
export async function startNasReceiver(opts: StartNasReceiverOptions = {}): Promise<RunningNasReceiver> {
  const log = opts.log ?? defaultLog;
  const cfg = opts.config ?? loadNasReceiverConfig();
  const aliveFile = opts.aliveFile ?? ALIVE_FILE;
  const aliveIntervalMs = opts.aliveIntervalMs ?? ALIVE_INTERVAL_MS;
  const redisReadyTimeoutMs = opts.redisReadyTimeoutMs ?? REDIS_READY_TIMEOUT_MS;
  const port = opts.port ?? NAS_RECEIVER_PORT;
  const host = opts.host ?? '0.0.0.0';

  let redisErrorLogged = 0;
  const ownsRedis = !opts.redis;
  const redis =
    opts.redis ??
    connectNasReceiverRedis(
      cfg.redisUrl,
      (e) => {
        if (Date.now() - redisErrorLogged > 60_000) {
          redisErrorLogged = Date.now();
          log('warn', 'Redis 連線錯誤', { error: e.message });
        }
      },
      {
        eventsMaxLen: cfg.eventsMaxLen,
        filesMaxLen: cfg.filesMaxLen,
      },
    );

  try {
    // M1: 先等 ioredis 進入 ready 狀態再 ping,避免 enableOfflineQueue: false 直接 reject
    await redis.waitReady(redisReadyTimeoutMs);
    await redis.ping();
  } catch (err) {
    if (ownsRedis) await redis.quit();
    throw err;
  }

  // 新行程尚無任何連線處於背壓暫停;清掉上一個行程停止時殘留的 paused=1,避免狀態頁一直顯示「暫停中」。
  // 只是狀態旗標,失敗不阻擋啟動(之後第一次背壓狀態沖洗也會覆寫)。
  try {
    await redis.resetPausedFlags([...cfg.allowedHosts.values()]);
  } catch (err) {
    log('warn', '重設 NAS 主機背壓暫停旗標失敗', { error: err instanceof Error ? err.message : String(err) });
  }

  const mirror = cfg.mirror
    ? createNasMirror({
        host: cfg.mirror.host,
        port: cfg.mirror.port,
        ca: cfg.mirror.ca,
        queueMaxItems: cfg.mirror.queueMaxItems,
        queueMaxBytes: cfg.mirror.queueMaxBytes,
        timeoutMs: cfg.mirror.timeoutMs,
        log,
      })
    : null;

  const server = createNasReceiverServer({
    config: cfg,
    redis,
    log,
    mirror,
    statusFlushIntervalMs: opts.statusFlushIntervalMs,
  });

  let boundPort: number;
  try {
    boundPort = await server.listen(port, host);
  } catch (err) {
    await mirror?.close().catch(() => undefined);
    if (ownsRedis) await redis.quit();
    throw err;
  }

  touchAlive(aliveFile);

  // 每 10 秒確認 Redis 存活才更新健康檢查存活檔(不多開 HTTP 埠)
  const aliveTimer = setInterval(() => {
    void redis
      .ping()
      .then(() => touchAlive(aliveFile))
      .catch(() => undefined);
  }, aliveIntervalMs);
  aliveTimer.unref();

  let stopPromise: Promise<void> | null = null;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      clearInterval(aliveTimer);
      await server.close().catch(() => undefined);
      await mirror?.close().catch(() => undefined);
      if (ownsRedis) await redis.quit();
      log('info', 'netops-nas-receiver 已停止', {
        counters: server.counters(),
        ...(mirror ? { mirrorStats: mirror.stats() } : {}),
      });
    })();
    return stopPromise;
  };

  log('info', 'netops-nas-receiver 啟動', {
    gwEnv: cfg.gwEnv,
    release: cfg.release,
    port: boundPort,
    tlsEnabled: Boolean(cfg.tls),
    requireClientCert: Boolean(cfg.tls?.requireClientCert),
    clientCaConfigured: Boolean(cfg.tls?.clientCa),
    allowedHosts: [...cfg.allowedHosts.values()],
    maxMessageBytes: cfg.maxMessageBytes,
    maxConnections: cfg.maxConnections,
    maxMessagesPerSec: cfg.maxMessagesPerSec,
    maxMessagesPerConnPerSec: cfg.maxMessagesPerConnPerSec,
    eventsMaxLen: cfg.eventsMaxLen,
    filesMaxLen: cfg.filesMaxLen,
    redisBudgetBytes: cfg.redisBudgetBytes,
    mirrorEnabled: Boolean(cfg.mirror),
    ...(cfg.mirror ? { mirrorTarget: `${cfg.mirror.host}:${cfg.mirror.port}` } : {}),
  });

  return {
    port: boundPort,
    counters: () => server.counters(),
    stop,
  };
}

async function main(): Promise<void> {
  const running = await startNasReceiver();
  const handleSignal = () => {
    void running.stop().finally(() => process.exit(0));
  };
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, handleSignal);
}

if (process.argv[1] && /nas-receiver[\\/]main\.(js|ts)$/.test(process.argv[1])) {
  main().catch((e) => {
    defaultLog('error', '啟動失敗', { error: String((e as Error)?.message ?? e) });
    process.exit(1);
  });
}
