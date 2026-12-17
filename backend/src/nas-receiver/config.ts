/**
 * netops-nas-receiver 設定(NS-5;docs/NAS-SYSLOG-PLAN.md §3.3、§7.3、§7.5、ARCHITECTURE D53)。
 * 缺少必要設定時啟動失敗,不加預設值繞過(AGENT.md §6);GW_ENV=prod / test 不允許明文。
 *
 *   GW_ENV                              dev / test / prod(必填)
 *   REDIS_URL                           redis://netops-redis:6379/0(必填)
 *   NAS_ALLOWED_HOSTS                   允許的 NAS Syslog HOSTNAME 白名單(逗號分隔,至少 1 台,例 GSMC-NAS)
 *   NAS_TLS_CERT_FILE                   TLS 伺服器憑證檔(test / prod 必填,只接受 *_FILE)
 *   NAS_TLS_KEY_FILE                    TLS 伺服器私鑰檔(test / prod 必填,只接受 *_FILE)
 *   NAS_TLS_CLIENT_CA_FILE              雙向 TLS 用戶端 CA 憑證檔(選用;NAS_TLS_REQUIRE_CLIENT_CERT=1 時必填)
 *   NAS_TLS_REQUIRE_CLIENT_CERT         0 / 1(預設 0;DSM 7.3.2 畫面無用戶端憑證選項〔待實測〕)
 *   NAS_ALLOW_PLAINTEXT                 0 / 1(預設 0;僅 GW_ENV=dev 可設 1,test / prod 拒絕)
 *   NAS_MAX_MESSAGE_BYTES               單筆訊息上限位元組(預設 8192 = 8 KB;§7.5)
 *   NAS_MAX_CONNECTIONS                 同時連線數上限(預設 16)
 *   NAS_MAX_MESSAGES_PER_SEC            全域每秒筆數上限(預設 1000)
 *   NAS_MAX_MESSAGES_PER_CONN_PER_SEC   單一連線每秒筆數上限(預設 800,不超過全域上限;建議 2)
 *   NAS_TLS_HANDSHAKE_TIMEOUT_MS        TLS 握手逾時毫秒(預設 10000)
 *   NAS_IDLE_TIMEOUT_MS                 閒置無完整訊息逾時毫秒(預設 300000 = 5 分鐘;建議 3)
 *   NAS_EVENTS_MAXLEN                   netops:nas:log:events MAXLEN ~ 上限(預設 15000;M4)
 *   NAS_FILES_MAXLEN                    netops:nas:log:files MAXLEN ~ 上限(預設 15000;M4)
 *   NAS_REDIS_BUDGET_BYTES              兩條 Stream 最壞情況總位元組預算(預設 268435456 = 256 MiB;M4)
 *   NAS_REDIS_MAX_INFLIGHT              進行中 Redis 寫入上限(預設 256)
 *   NAS_BACKPRESSURE_MAX_PAUSE_MS       白名單主機背壓單次最長暫停毫秒(預設 30000 = 30 秒;超過退回丟棄 droppedBackpressureTimeout)
 *   正式區轉送測試區(僅 GW_ENV=prod 可開啟;NQ3 ②、比照 D52):
 *     NETOPS_NAS_MIRROR_ENABLED         0 / 1(預設 0)
 *     NETOPS_NAS_MIRROR_HOST            測試區主機 IP / 主機名(例 10.10.130.124),禁止指向自己
 *     NETOPS_NAS_MIRROR_PORT            測試區埠號(預設 51296)
 *     NETOPS_NAS_MIRROR_CA_FILE         驗證測試區 TLS 憑證的 CA 檔(只接受 *_FILE)
 *     NETOPS_NAS_MIRROR_QUEUE_MAX_ITEMS 佇列筆數上限(預設 1000)
 *     NETOPS_NAS_MIRROR_QUEUE_MAX_BYTES 佇列總位元組上限(預設 8388608 = 8 MiB)
 *     NETOPS_NAS_MIRROR_TIMEOUT_MS      單次轉送逾時毫秒(預設 5000)
 *     NETOPS_NAS_MIRROR_SELF_HOSTS      正式區自身主機黑名單(逗號分隔,追加於預設 10.10.130.122)
 */
import { readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import {
  DEFAULT_NAS_EVENTS_MAXLEN,
  DEFAULT_NAS_FILES_MAXLEN,
  DEFAULT_NAS_REDIS_BUDGET_BYTES,
  NAS_STREAM_ENTRY_OVERHEAD_BYTES,
} from '../infra/redis/nas-receiver.js';

export const NAS_RECEIVER_PORT = 51296;
export const DEFAULT_MAX_MESSAGE_BYTES = 8192;
export const DEFAULT_MAX_CONNECTIONS = 16;
export const DEFAULT_MAX_MESSAGES_PER_SEC = 1000;
export const DEFAULT_MAX_MESSAGES_PER_CONN_PER_SEC = 800;
export const DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_REDIS_MAX_INFLIGHT = 256;
export const DEFAULT_BACKPRESSURE_MAX_PAUSE_MS = 30_000;

export const DEFAULT_MIRROR_QUEUE_MAX_ITEMS = 1000;
export const DEFAULT_MIRROR_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MIRROR_TIMEOUT_MS = 5000;
/** 正式區主機 3 預設自身黑名單(容器內 networkInterfaces() 只有 Docker 網卡;NETOPS_NAS_MIRROR_SELF_HOSTS 採合併追加) */
export const DEFAULT_PROD_SELF_HOSTS = ['10.10.130.122'] as const;

/** 合法 Syslog 主機名稱(英數、點、連字號、底線,長度 1–64) */
export const ALLOWED_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface NasTlsConfig {
  cert: Buffer;
  key: Buffer;
  clientCa: Buffer | null;
  requireClientCert: boolean;
}

export interface NasMirrorConfig {
  host: string;
  port: number;
  ca: Buffer;
  queueMaxItems: number;
  queueMaxBytes: number;
  timeoutMs: number;
}

export interface NasReceiverConfig {
  gwEnv: 'dev' | 'test' | 'prod';
  redisUrl: string;
  release: string;
  /** 小寫鍵 → 設定檔正規化名稱(用來組 Redis 鍵,絕不直接用輸入值) */
  allowedHosts: ReadonlyMap<string, string>;
  tls: NasTlsConfig | null;
  maxMessageBytes: number;
  maxConnections: number;
  maxMessagesPerSec: number;
  maxMessagesPerConnPerSec: number;
  tlsHandshakeTimeoutMs: number;
  idleTimeoutMs: number;
  eventsMaxLen: number;
  filesMaxLen: number;
  redisBudgetBytes: number;
  redisMaxInflight: number;
  /** 白名單主機背壓單次最長暫停毫秒(預設 30000;超過才退回丟棄並計 droppedBackpressureTimeout) */
  backpressureMaxPauseMs: number;
  mirror: NasMirrorConfig | null;
}

export class NasReceiverConfigError extends Error {}

const str = (env: NodeJS.ProcessEnv, k: string) => (env[k] ?? '').trim();

function flag01(env: NodeJS.ProcessEnv, key: string, fallback: '0' | '1' = '0'): boolean {
  const raw = str(env, key) || fallback;
  if (raw !== '0' && raw !== '1') throw new NasReceiverConfigError(`${key} 只能是 0 或 1`);
  return raw === '1';
}

function intInRange(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new NasReceiverConfigError(`${key} 必須是整數`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new NasReceiverConfigError(`${key} 範圍必須介於 ${min} 到 ${max}`);
  }
  return n;
}

function readSecretFile(envKey: string, filePath: string): Buffer {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (e) {
    throw new NasReceiverConfigError(`無法讀取 ${envKey}:${(e as NodeJS.ErrnoException).code ?? 'ERROR'}`);
  }
  if (buf.length === 0) {
    throw new NasReceiverConfigError(`${envKey} 內容不可為空`);
  }
  return buf;
}

function parseAllowedHosts(raw: string): Map<string, string> {
  if (!raw) throw new NasReceiverConfigError('缺少 NAS_ALLOWED_HOSTS(至少須設定一台 NAS 主機名稱)');
  const map = new Map<string, string>();
  for (const part of raw.split(',')) {
    const h = part.trim();
    if (!h) continue;
    if (!ALLOWED_HOST_RE.test(h)) {
      throw new NasReceiverConfigError(`NAS_ALLOWED_HOSTS 包含格式錯誤的主機名稱:${h}`);
    }
    if (h.startsWith('_')) {
      throw new NasReceiverConfigError(`NAS_ALLOWED_HOSTS 不可使用底線開頭保留名稱:${h}`);
    }
    map.set(h.toLowerCase(), h);
  }
  if (map.size === 0) throw new NasReceiverConfigError('NAS_ALLOWED_HOSTS 至少須設定一台 NAS 主機名稱');
  return map;
}

function parseSelfHosts(raw: string, gwEnv: 'dev' | 'test' | 'prod'): Set<string> {
  const out = new Set<string>(gwEnv === 'prod' ? DEFAULT_PROD_SELF_HOSTS : []);
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const h = part.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (h) out.add(h);
  }
  return out;
}

function collectLocalHosts(): Set<string> {
  const hosts = new Set<string>([
    'localhost',
    'localhost.localdomain',
    '0.0.0.0',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    'netops-nas-receiver',
    'host.docker.internal',
    hostname().toLowerCase(),
  ]);
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      hosts.add(addr.address.toLowerCase());
    }
  }
  return hosts;
}

/** 判斷轉送目標主機是否指向本機或自身(防止轉送循環) */
export function isSelfMirrorHost(rawHostInput: string, extraSelfHosts: ReadonlySet<string> = new Set()): boolean {
  const rawHost = rawHostInput.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawHost) return true;
  if (rawHost === 'localhost' || rawHost.endsWith('.localhost')) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(rawHost)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(rawHost)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{4}$/.test(rawHost)) return true;
  if (rawHost === '::ffff:0.0.0.0' || rawHost === '::ffff:0:0') return true;
  if (collectLocalHosts().has(rawHost)) return true;
  if (extraSelfHosts.has(rawHost)) return true;
  return false;
}

function loadTlsConfig(env: NodeJS.ProcessEnv, gwEnv: 'dev' | 'test' | 'prod'): NasTlsConfig | null {
  for (const forbidden of ['NAS_TLS_CERT', 'NAS_TLS_KEY', 'NAS_TLS_CLIENT_CA']) {
    if (str(env, forbidden)) {
      throw new NasReceiverConfigError(`不可用 ${forbidden} 明文設定,請改用 ${forbidden}_FILE`);
    }
  }
  const allowPlaintext = flag01(env, 'NAS_ALLOW_PLAINTEXT', '0');
  if (allowPlaintext && gwEnv !== 'dev') {
    throw new NasReceiverConfigError(`GW_ENV=${gwEnv} 不允許明文接收(NAS_ALLOW_PLAINTEXT=1 僅限 dev)`);
  }

  const certFile = str(env, 'NAS_TLS_CERT_FILE');
  const keyFile = str(env, 'NAS_TLS_KEY_FILE');
  const requireClientCert = flag01(env, 'NAS_TLS_REQUIRE_CLIENT_CERT', '0');
  const clientCaFile = str(env, 'NAS_TLS_CLIENT_CA_FILE');

  if (allowPlaintext && !certFile && !keyFile) {
    if (requireClientCert) {
      throw new NasReceiverConfigError('明文模式不可啟用 NAS_TLS_REQUIRE_CLIENT_CERT=1');
    }
    return null;
  }

  if (!certFile) throw new NasReceiverConfigError('缺少 NAS_TLS_CERT_FILE');
  if (!keyFile) throw new NasReceiverConfigError('缺少 NAS_TLS_KEY_FILE');
  const cert = readSecretFile('NAS_TLS_CERT_FILE', certFile);
  const key = readSecretFile('NAS_TLS_KEY_FILE', keyFile);

  let clientCa: Buffer | null = null;
  if (requireClientCert) {
    if (!clientCaFile) throw new NasReceiverConfigError('啟用雙向 TLS(NAS_TLS_REQUIRE_CLIENT_CERT=1)時必須設定 NAS_TLS_CLIENT_CA_FILE');
    clientCa = readSecretFile('NAS_TLS_CLIENT_CA_FILE', clientCaFile);
  } else if (clientCaFile) {
    clientCa = readSecretFile('NAS_TLS_CLIENT_CA_FILE', clientCaFile);
  }

  return { cert, key, clientCa, requireClientCert };
}

function loadMirrorConfig(env: NodeJS.ProcessEnv, gwEnv: 'dev' | 'test' | 'prod'): NasMirrorConfig | null {
  if (str(env, 'NETOPS_NAS_MIRROR_CA')) {
    throw new NasReceiverConfigError('不可用 NETOPS_NAS_MIRROR_CA 明文設定,請改用 NETOPS_NAS_MIRROR_CA_FILE');
  }
  const enabled = flag01(env, 'NETOPS_NAS_MIRROR_ENABLED', '0');
  if (!enabled) return null;

  if (gwEnv !== 'prod') {
    throw new NasReceiverConfigError(`只有 GW_ENV=prod 才能啟用 NETOPS_NAS_MIRROR_ENABLED=1(目前為 ${gwEnv})`);
  }

  const host = str(env, 'NETOPS_NAS_MIRROR_HOST');
  if (!host) throw new NasReceiverConfigError('啟用轉送時必須設定 NETOPS_NAS_MIRROR_HOST');
  if (/[/:@\s]/.test(host.replace(/^\[|\]$/g, '')) && !/^[0-9a-fA-F:]+$/.test(host.replace(/^\[|\]$/g, ''))) {
    throw new NasReceiverConfigError('NETOPS_NAS_MIRROR_HOST 只能填主機 IP 或主機名稱(不含協定或埠號)');
  }
  const selfHosts = parseSelfHosts(str(env, 'NETOPS_NAS_MIRROR_SELF_HOSTS'), gwEnv);
  if (isSelfMirrorHost(host, selfHosts)) {
    throw new NasReceiverConfigError('NETOPS_NAS_MIRROR_HOST 不可指向本機或正式區自身(防止轉送循環)');
  }

  const port = intInRange(env, 'NETOPS_NAS_MIRROR_PORT', NAS_RECEIVER_PORT, 1, 65535);
  const caFile = str(env, 'NETOPS_NAS_MIRROR_CA_FILE');
  if (!caFile) throw new NasReceiverConfigError('啟用轉送時必須設定 NETOPS_NAS_MIRROR_CA_FILE(走 TLS 驗證測試區憑證)');
  const ca = readSecretFile('NETOPS_NAS_MIRROR_CA_FILE', caFile);

  const queueMaxItems = intInRange(env, 'NETOPS_NAS_MIRROR_QUEUE_MAX_ITEMS', DEFAULT_MIRROR_QUEUE_MAX_ITEMS, 1, 50_000);
  const queueMaxBytes = intInRange(env, 'NETOPS_NAS_MIRROR_QUEUE_MAX_BYTES', DEFAULT_MIRROR_QUEUE_MAX_BYTES, 64 * 1024, 128 * 1024 * 1024);
  const timeoutMs = intInRange(env, 'NETOPS_NAS_MIRROR_TIMEOUT_MS', DEFAULT_MIRROR_TIMEOUT_MS, 500, 30_000);

  return {
    host: host.replace(/^\[|\]$/g, ''),
    port,
    ca,
    queueMaxItems,
    queueMaxBytes,
    timeoutMs,
  };
}

export function loadNasReceiverConfig(env: NodeJS.ProcessEnv = process.env): NasReceiverConfig {
  const gwEnv = str(env, 'GW_ENV');
  if (gwEnv !== 'dev' && gwEnv !== 'test' && gwEnv !== 'prod') {
    throw new NasReceiverConfigError(`GW_ENV 只能是 dev / test / prod:${gwEnv || '(未設定)'}`);
  }
  const redisUrl = str(env, 'REDIS_URL');
  if (!/^rediss?:\/\//.test(redisUrl)) {
    throw new NasReceiverConfigError('REDIS_URL 必須設定,且以 redis:// 或 rediss:// 開頭');
  }
  const allowedHosts = parseAllowedHosts(str(env, 'NAS_ALLOWED_HOSTS'));
  const tls = loadTlsConfig(env, gwEnv);
  const maxMessageBytes = intInRange(env, 'NAS_MAX_MESSAGE_BYTES', DEFAULT_MAX_MESSAGE_BYTES, 512, 65_536);
  const maxConnections = intInRange(env, 'NAS_MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS, 1, 256);
  const maxMessagesPerSec = intInRange(env, 'NAS_MAX_MESSAGES_PER_SEC', DEFAULT_MAX_MESSAGES_PER_SEC, 1, 100_000);
  const defaultPerConn = Math.min(DEFAULT_MAX_MESSAGES_PER_CONN_PER_SEC, maxMessagesPerSec);
  const maxMessagesPerConnPerSec = intInRange(
    env,
    'NAS_MAX_MESSAGES_PER_CONN_PER_SEC',
    defaultPerConn,
    1,
    maxMessagesPerSec,
  );
  const tlsHandshakeTimeoutMs = intInRange(env, 'NAS_TLS_HANDSHAKE_TIMEOUT_MS', DEFAULT_TLS_HANDSHAKE_TIMEOUT_MS, 1000, 60_000);
  const idleTimeoutMs = intInRange(env, 'NAS_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 5000, 3_600_000);
  const eventsMaxLen = intInRange(env, 'NAS_EVENTS_MAXLEN', DEFAULT_NAS_EVENTS_MAXLEN, 1000, 500_000);
  const filesMaxLen = intInRange(env, 'NAS_FILES_MAXLEN', DEFAULT_NAS_FILES_MAXLEN, 1000, 500_000);
  const redisBudgetBytes = intInRange(
    env,
    'NAS_REDIS_BUDGET_BYTES',
    DEFAULT_NAS_REDIS_BUDGET_BYTES,
    16 * 1024 * 1024,
    1024 * 1024 * 1024,
  );
  // M4: 以最壞情況(每筆 maxMessageBytes + 200 B 開銷)驗證不超過共用 Redis 預算
  const worstCaseBytes = (eventsMaxLen + filesMaxLen) * (maxMessageBytes + NAS_STREAM_ENTRY_OVERHEAD_BYTES);
  if (worstCaseBytes > redisBudgetBytes) {
    throw new NasReceiverConfigError(
      `Stream 最壞情況容量(${worstCaseBytes} bytes = (${eventsMaxLen}+${filesMaxLen})×(${maxMessageBytes}+${NAS_STREAM_ENTRY_OVERHEAD_BYTES}))超過 NAS_REDIS_BUDGET_BYTES(${redisBudgetBytes} bytes),請調降 NAS_EVENTS_MAXLEN / NAS_FILES_MAXLEN 或調整預算`,
    );
  }
  const redisMaxInflight = intInRange(env, 'NAS_REDIS_MAX_INFLIGHT', DEFAULT_REDIS_MAX_INFLIGHT, 1, 4096);
  const backpressureMaxPauseMs = intInRange(
    env,
    'NAS_BACKPRESSURE_MAX_PAUSE_MS',
    DEFAULT_BACKPRESSURE_MAX_PAUSE_MS,
    1000,
    300_000,
  );
  const mirror = loadMirrorConfig(env, gwEnv);

  return {
    gwEnv,
    redisUrl,
    release: str(env, 'RELEASE_SHA').slice(0, 40) || 'dev',
    allowedHosts,
    tls,
    maxMessageBytes,
    maxConnections,
    maxMessagesPerSec,
    maxMessagesPerConnPerSec,
    tlsHandshakeTimeoutMs,
    idleTimeoutMs,
    eventsMaxLen,
    filesMaxLen,
    redisBudgetBytes,
    redisMaxInflight,
    backpressureMaxPauseMs,
    mirror,
  };
}
