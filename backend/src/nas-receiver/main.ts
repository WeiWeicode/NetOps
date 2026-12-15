/**
 * netops-nas-receiver 進入點(NS-5;ARCHITECTURE D53、docs/NAS-SYSLOG-PLAN.md §3):
 * 和 netops-api 同一個映像,Compose 以
 *   command: ["node", "dist/src/nas-receiver/main.js"]
 * 啟動。只收群暉 NAS Syslog(TCP / TLS :51296)、只寫 netops-redis;不連 ClickHouse、不是 Gateway 上游。
 * 健康檢查透過寫入 /tmp/netops-nas-receiver.alive(同 netops-ingest),不對外多開埠。
 */
import { writeFileSync } from 'node:fs';
import { connectNasReceiverRedis } from '../infra/redis/nas-receiver.js';
import { loadNasReceiverConfig, NAS_RECEIVER_PORT } from './config.js';
import { createNasMirror, type Log } from './mirror.js';
import { createNasReceiverServer } from './server.js';

export const ALIVE_FILE = '/tmp/netops-nas-receiver.alive';
const ALIVE_INTERVAL_MS = 10_000;

const log: Log = (level, msg, extra = {}) =>
  // 一行 JSON(同 netops-ad-receiver / netops-ingest);絕不含訊息內容與私鑰
  console.log(JSON.stringify({ level, time: new Date().toISOString(), service: 'netops-nas-receiver', msg, ...extra }));

function touchAlive(): void {
  try {
    writeFileSync(ALIVE_FILE, `${Date.now()}\n`);
  } catch {
    // /tmp 不可寫時讓 Docker healthcheck 失敗
  }
}

async function main(): Promise<void> {
  const cfg = loadNasReceiverConfig();
  let redisErrorLogged = 0;
  const redis = connectNasReceiverRedis(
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

  // 啟動時先確認 Redis 可連
  await redis.ping();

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
  });

  await server.listen(NAS_RECEIVER_PORT, '0.0.0.0');
  touchAlive();

  // 每 10 秒確認 Redis 存活才更新健康檢查存活檔(不多開 HTTP 埠)
  const aliveTimer = setInterval(() => {
    void redis
      .ping()
      .then(() => touchAlive())
      .catch(() => undefined);
  }, ALIVE_INTERVAL_MS);
  aliveTimer.unref();

  const stop = async () => {
    clearInterval(aliveTimer);
    await server.close().catch(() => undefined);
    await mirror?.close().catch(() => undefined);
    await redis.quit();
    log('info', 'netops-nas-receiver 已停止', { counters: server.counters() });
    process.exit(0);
  };
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => void stop());

  log('info', 'netops-nas-receiver 啟動', {
    gwEnv: cfg.gwEnv,
    release: cfg.release,
    port: NAS_RECEIVER_PORT,
    tlsEnabled: Boolean(cfg.tls),
    requireClientCert: Boolean(cfg.tls?.requireClientCert),
    allowedHosts: [...cfg.allowedHosts.values()],
    maxMessageBytes: cfg.maxMessageBytes,
    maxConnections: cfg.maxConnections,
    maxMessagesPerSec: cfg.maxMessagesPerSec,
    mirrorEnabled: Boolean(cfg.mirror),
    ...(cfg.mirror ? { mirrorTarget: `${cfg.mirror.host}:${cfg.mirror.port}` } : {}),
  });
}

if (process.argv[1] && /nas-receiver[\\/]main\.(js|ts)$/.test(process.argv[1])) {
  main().catch((e) => {
    log('error', '啟動失敗', { error: String((e as Error)?.message ?? e) });
    process.exit(1);
  });
}
