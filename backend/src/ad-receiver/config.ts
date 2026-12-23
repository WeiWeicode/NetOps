/**
 * netops-ad-receiver 設定(AD-1;deploy/docker-compose.yml 的 netops-ad-receiver)。缺少必要設定時啟動失敗,不加預設值繞過(AGENT.md §6)。
 *   GW_ENV                              dev / test / prod
 *   REDIS_URL                           redis://netops-redis:6379/0
 *   AD_AGENT_TOKENS_FILE                DC Token 對應表(Docker secret ad_agent_tokens;deploy/host2-set-ad-secrets.sh 產生,只含 Token 雜湊)
 *   AD_EVENTS_MAXLEN                    netops:ad:log:events 筆數上限(MAXLEN ~;預設 500000 ≈ 270 MB,範圍 10000~600000,netops-redis 只有 2 GB)
 *   RELEASE_SHA                         寫進日誌(哪一版在跑)
 *   正式區轉送端(僅 GW_ENV=prod 可開啟):
 *     NETOPS_AD_MIRROR_ENABLED          0 / 1(預設 0)
 *     NETOPS_AD_MIRROR_URL              測試區 receiver 位址(例 http://10.10.130.124:51295),禁止指向自己
 *     NETOPS_AD_MIRROR_TOKEN_FILE       轉送專用 Token 檔(只接受 *_FILE,拒絕明文環境變數)
 *     NETOPS_AD_MIRROR_QUEUE_MAX_ITEMS  佇列筆數上限(預設 200)
 *     NETOPS_AD_MIRROR_QUEUE_MAX_BYTES  佇列總位元組上限(預設 16777216 = 16 MiB)
 *     NETOPS_AD_MIRROR_TIMEOUT_MS       單次轉送逾時毫秒(預設 5000)
 *     NETOPS_AD_MIRROR_SELF_HOSTS       正式區自身主機 IP/主機名黑名單(逗號分隔,防轉送迴圈;與正式區預設 10.10.130.122 合併追加)
 *   測試區接收端(僅 GW_ENV=test 可接受轉送 Token):
 *     NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE 轉送 Token 雜湊檔(sha256:<64-hex>,只接受 *_FILE)
 *     NETOPS_AD_MIRROR_ALLOWED_COMPUTERS 允許轉送代表的 DC 清單(逗號分隔,例 GSMC-DC1)
 * 埠號固定 51295(Gateway BACKEND-GUIDE §3.3 登記,Gateway !34);Compose 只發佈在 127.0.0.1,主機以 portproxy 轉入、
 * Windows 防火牆列 DC IP(審查 H3;不做 AD_ALLOWED_SOURCES:容器看到的來源是 Docker 閘道,不是 DC IP)。
 */
import { readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { DEFAULT_AD_EVENTS_MAXLEN } from '../infra/redis/ad-receiver.js';
import {
  COMPUTER_RE,
  parseMirrorAcceptTokenFile,
  parseTokenTable,
  TOKEN_RE,
  TokenFileError,
  type TokenTable,
} from './tokens.js';

export const AD_RECEIVER_PORT = 51295;
export const DEFAULT_MIRROR_QUEUE_MAX_ITEMS = 200;
export const DEFAULT_MIRROR_QUEUE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MIRROR_TIMEOUT_MS = 5000;
/** N13 / S1: 正式區自身主機預設黑名單(容器內 networkInterfaces() 只有 Docker 內部網卡;NETOPS_AD_MIRROR_SELF_HOSTS 採合併追加,不會覆寫移除預設值) */
export const DEFAULT_PROD_SELF_HOSTS = ['10.10.130.122'] as const;

function parseSelfHosts(raw: string, gwEnv: 'dev' | 'test' | 'prod'): Set<string> {
  const out = new Set<string>(gwEnv === 'prod' ? DEFAULT_PROD_SELF_HOSTS : []);
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const h = part.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (h) out.add(h);
  }
  return out;
}

export interface MirrorSenderConfig {
  url: string;
  token: string;
  queueMaxItems: number;
  queueMaxBytes: number;
  timeoutMs: number;
}

export interface MirrorAcceptConfig {
  tokenHash: Buffer;
  /** 允許轉送代表的 DC 主機名稱(全部大寫) */
  allowedComputers: ReadonlySet<string>;
}

export interface AdReceiverConfig {
  gwEnv: 'dev' | 'test' | 'prod';
  redisUrl: string;
  tokens: TokenTable;
  release: string;
  /** AD 事件 Stream 筆數上限,避免 AD 暴量擠掉 PA log */
  eventsMaxLen: number;
  mirror: MirrorSenderConfig | null;
  mirrorAccept: MirrorAcceptConfig | null;
}

export class AdReceiverConfigError extends Error {}

const str = (env: NodeJS.ProcessEnv, k: string) => (env[k] ?? '').trim();

function intInRange(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new AdReceiverConfigError(`${key} 必須是整數`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new AdReceiverConfigError(`${key} 範圍必須介於 ${min} 到 ${max}`);
  }
  return n;
}

/** 收集本機 / 容器本身的 IP 與主機名稱,防止正式區把轉送目標指向自己造成循環 */
function collectLocalHosts(): Set<string> {
  const hosts = new Set<string>([
    'localhost',
    'localhost.localdomain',
    '0.0.0.0',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    'netops-ad-receiver',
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

/** 判斷目標 URL 是否指向本機或自身(含 loopback、容器名稱、本機介面 IP、正式區主機 3 自身 IP) */
export function isSelfMirrorUrl(parsed: URL, extraSelfHosts: ReadonlySet<string> = new Set()): boolean {
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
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

function parseMirrorUrl(raw: string, extraSelfHosts: ReadonlySet<string>): string {
  if (!raw) throw new AdReceiverConfigError('啟用轉送時必須設定 NETOPS_AD_MIRROR_URL');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_URL 格式錯誤');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_URL 只接受 http:// 或 https://');
  }
  if (parsed.username || parsed.password) {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_URL 不可包含帳號密碼');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_URL 不可包含路徑、查詢參數或片段');
  }
  if (isSelfMirrorUrl(parsed, extraSelfHosts)) {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_URL 不可指向本機或正式區自身(防止轉送循環)');
  }
  return parsed.origin;
}

function loadMirrorSenderConfig(env: NodeJS.ProcessEnv, gwEnv: 'dev' | 'test' | 'prod'): MirrorSenderConfig | null {
  if (str(env, 'NETOPS_AD_MIRROR_TOKEN')) {
    throw new AdReceiverConfigError('不可用 NETOPS_AD_MIRROR_TOKEN 明文設定,請改用 NETOPS_AD_MIRROR_TOKEN_FILE');
  }
  const enabledRaw = str(env, 'NETOPS_AD_MIRROR_ENABLED') || '0';
  if (enabledRaw !== '0' && enabledRaw !== '1') {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_ENABLED 只能是 0 或 1');
  }
  if (enabledRaw === '0') return null;

  if (gwEnv !== 'prod') {
    throw new AdReceiverConfigError(`只有 GW_ENV=prod 才能啟用 NETOPS_AD_MIRROR_ENABLED=1(目前為 ${gwEnv})`);
  }
  const selfHosts = parseSelfHosts(str(env, 'NETOPS_AD_MIRROR_SELF_HOSTS'), gwEnv);
  const url = parseMirrorUrl(str(env, 'NETOPS_AD_MIRROR_URL'), selfHosts);
  const tokenFile = str(env, 'NETOPS_AD_MIRROR_TOKEN_FILE');
  if (!tokenFile) throw new AdReceiverConfigError('啟用轉送時必須設定 NETOPS_AD_MIRROR_TOKEN_FILE');
  let token: string;
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
  } catch (e) {
    throw new AdReceiverConfigError(`無法讀取 NETOPS_AD_MIRROR_TOKEN_FILE:${(e as NodeJS.ErrnoException).code ?? 'ERROR'}`);
  }
  if (!TOKEN_RE.test(token)) {
    throw new AdReceiverConfigError('NETOPS_AD_MIRROR_TOKEN_FILE 內容格式錯誤(長度須為 32–128 字的英數 / - / _)');
  }
  const queueMaxItems = intInRange(env, 'NETOPS_AD_MIRROR_QUEUE_MAX_ITEMS', DEFAULT_MIRROR_QUEUE_MAX_ITEMS, 1, 10_000);
  const queueMaxBytes = intInRange(env, 'NETOPS_AD_MIRROR_QUEUE_MAX_BYTES', DEFAULT_MIRROR_QUEUE_MAX_BYTES, 64 * 1024, 128 * 1024 * 1024);
  const timeoutMs = intInRange(env, 'NETOPS_AD_MIRROR_TIMEOUT_MS', DEFAULT_MIRROR_TIMEOUT_MS, 500, 30_000);
  return { url, token, queueMaxItems, queueMaxBytes, timeoutMs };
}

function loadMirrorAcceptConfig(env: NodeJS.ProcessEnv, gwEnv: 'dev' | 'test' | 'prod'): MirrorAcceptConfig | null {
  if (str(env, 'NETOPS_AD_MIRROR_ACCEPT_TOKEN')) {
    throw new AdReceiverConfigError('不可用 NETOPS_AD_MIRROR_ACCEPT_TOKEN 明文設定,請改用 NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE');
  }
  const tokenFile = str(env, 'NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE');
  const allowedRaw = str(env, 'NETOPS_AD_MIRROR_ALLOWED_COMPUTERS');

  if (!tokenFile) {
    if (allowedRaw && gwEnv !== 'test') {
      throw new AdReceiverConfigError(`只有 GW_ENV=test 才能設定 NETOPS_AD_MIRROR_ALLOWED_COMPUTERS(目前為 ${gwEnv})`);
    }
    return null;
  }

  if (gwEnv !== 'test') {
    throw new AdReceiverConfigError(`只有 GW_ENV=test 才能接受轉送 Token(目前為 ${gwEnv})`);
  }

  let text: string;
  try {
    text = readFileSync(tokenFile, 'utf8');
  } catch (e) {
    throw new AdReceiverConfigError(`無法讀取 NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE:${(e as NodeJS.ErrnoException).code ?? 'ERROR'}`);
  }
  let tokenHash: Buffer;
  try {
    tokenHash = parseMirrorAcceptTokenFile(text);
  } catch (e) {
    throw new AdReceiverConfigError(e instanceof TokenFileError ? e.message : '轉送 Token 雜湊檔無法解析');
  }

  const allowedComputers = new Set<string>();
  for (const part of allowedRaw.split(',')) {
    const c = part.trim();
    if (!c) continue;
    if (!COMPUTER_RE.test(c)) {
      throw new AdReceiverConfigError('NETOPS_AD_MIRROR_ALLOWED_COMPUTERS 包含格式錯誤的主機名稱');
    }
    allowedComputers.add(c.toUpperCase());
  }
  if (!allowedComputers.size) {
    throw new AdReceiverConfigError('啟用轉送接收時必須設定 NETOPS_AD_MIRROR_ALLOWED_COMPUTERS(至少一台 DC)');
  }
  return { tokenHash, allowedComputers };
}

export function loadAdReceiverConfig(env: NodeJS.ProcessEnv = process.env): AdReceiverConfig {
  const gwEnv = str(env, 'GW_ENV');
  if (gwEnv !== 'dev' && gwEnv !== 'test' && gwEnv !== 'prod') throw new AdReceiverConfigError(`GW_ENV 只能是 dev / test / prod:${gwEnv || '(未設定)'}`);
  const redisUrl = str(env, 'REDIS_URL');
  if (!/^rediss?:\/\//.test(redisUrl)) throw new AdReceiverConfigError('REDIS_URL 必須設定,且以 redis:// 或 rediss:// 開頭');
  // 對應表只接受檔案(Docker secret),沒有明文環境變數的寫法
  if (str(env, 'AD_AGENT_TOKENS')) throw new AdReceiverConfigError('不可用 AD_AGENT_TOKENS 明文設定,請改用 AD_AGENT_TOKENS_FILE(Docker secret)');
  const file = str(env, 'AD_AGENT_TOKENS_FILE');
  if (!file) throw new AdReceiverConfigError('缺少 AD_AGENT_TOKENS_FILE');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new AdReceiverConfigError(`無法讀取 AD_AGENT_TOKENS_FILE:${(e as NodeJS.ErrnoException).code ?? 'ERROR'}`);
  }
  let tokens: TokenTable;
  try {
    tokens = parseTokenTable(text);
  } catch (e) {
    throw new AdReceiverConfigError(e instanceof TokenFileError ? e.message : 'DC Token 對應表無法解析');
  }
  const eventsMaxLen = intInRange(env, 'AD_EVENTS_MAXLEN', DEFAULT_AD_EVENTS_MAXLEN, 10_000, 600_000);
  const mirror = loadMirrorSenderConfig(env, gwEnv);
  const mirrorAccept = loadMirrorAcceptConfig(env, gwEnv);
  return { gwEnv, redisUrl, tokens, release: str(env, 'RELEASE_SHA').slice(0, 40) || 'dev', eventsMaxLen, mirror, mirrorAccept };
}
