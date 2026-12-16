/**
 * 設定:Gateway 相關(GW_ENV、SERVICE_CODE、GW_BASE_URL、API Key…)由 SDK loadGatewayEnv 讀取,
 * 本檔補上服務自己的設定(資料目錄、FTP、明細查詢、背景同步)。部署區差異見 AGENT.md §6;
 * 缺少必要設定時啟動失敗,不加預設值繞過(test / prod 的資料目錄與 FTP 都必填)。
 * 機密一律讀 <NAME>_FILE(Docker secret);dev / test 可用明文 <NAME>,正式區只接受 _FILE(同 SDK 的 GW_API_KEY)。
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayEnvError, isGatewayPort, loadGatewayEnv, loadMonitorEnv, type GatewayEnv, type GwEnv, type MonitorEnv } from '@giganexus/backend-sdk';
import type { NetOpsDbConfig } from './infra/db/client.js';
import type { SmartItDbConfig } from './infra/mssql/smartit.js';
import {
  DEFAULT_HEALTH_RULES,
  DEFAULT_ZONE_DEPT_CODES,
  DEFAULT_MACHINE_AGE_YEARS,
  DEFAULT_REBOOT_DAYS,
  validateNamePatterns,
  type EndpointHealthRules,
  type EndpointZoneConfig,
} from './modules/endpoints/health.js';
import { DEFAULT_BULK_UPLOAD_MB_PER_DAY } from './modules/endpoints/audit-utils.js';
import { DEFAULT_WINDOWS_BUILTIN_GROUPS } from './modules/ad-directory/core/mask.js';
import {
  DEFAULT_KNOWN_ISSUES_INTERVAL_MS,
  DEFAULT_KNOWN_ISSUES_MAX_BYTES,
  DEFAULT_KNOWN_ISSUES_TIMEOUT_MS,
  DEFAULT_KNOWN_ISSUES_URLS,
  type KnownIssuesConfig,
} from './infra/ms-release-health.js';
import {
  DEFAULT_MSRC_BASE_URL,
  DEFAULT_MSRC_COOLDOWN_SEC,
  DEFAULT_MSRC_INTERVAL_MS,
  DEFAULT_MSRC_MAX_BYTES,
  DEFAULT_MSRC_MONTHS,
  DEFAULT_MSRC_TIMEOUT_MS,
  type MsrcCatalogConfig,
} from './infra/ms-update-catalog.js';
import { safeMsUrl } from './modules/endpoints/known-issues.js';

/** 服務代碼與 port(ARCHITECTURE D1、Gateway BACKEND-GUIDE §3.3) */
export const SERVICE_CODE = 'netops-api';
export const DEFAULT_PORT = 51292;

/** PA 其他類型 log 的 FTP 目錄(舊版 server/config.js 的預設值);設成 - 表示不匯入該類型 */
export const EVENT_DIR_ENV = {
  threat: ['FTP_THREAT_DIR', '/threat'],
  url: ['FTP_URL_DIR', '/url-filtering'],
  data: ['FTP_DATA_FILTER_DIR', '/data-filtering'],
  wildfire: ['FTP_WILDFIRE_DIR', '/wildfire-submissions'],
  decryption: ['FTP_DECRYPTION_DIR', '/decryption'],
  globalprotect: ['FTP_GLOBALPROTECT_DIR', '/globalprotect'],
  userid: ['FTP_USERID_DIR', '/user-id'],
} as const;
export type EventType = keyof typeof EVENT_DIR_ENV;

export interface FtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  /** FTPS(explicit TLS);預設一般 FTP */
  secure: boolean;
  /** FTPS 時是否接受自簽憑證(FTP_TLS_INSECURE=1);預設驗證憑證 */
  tlsInsecure: boolean;
  /** 畫面上只能瀏覽這個目錄以下 */
  root: string;
  /** PA TRAFFIC log 目錄與檔名規則 */
  logDir: string;
  pattern: RegExp;
  /** PA 其他類型 log 的目錄;空字串 = 不匯入 */
  eventDirs: Record<EventType, string>;
  /** AD 事件匯出目錄({dir}/yyyyMMdd/*.csv) */
  adDir: string;
  /** 本服務同時開啟的 FTP 連線上限(匯入與明細查詢共用;AGENT.md §6:test 1、prod 2) */
  maxConnections: number;
  /** 自動同步間隔(分鐘),0 = 不自動同步;NETOPS_AI_SOURCE=clickhouse 時一律 0(AC7,只剩正式區 C6 前的 AI 舊路徑使用) */
  syncMinutes: number;
}

/**
 * AI(IMPL-PLAN A1、ARCHITECTURE D23、PA-LIVE-PLAN §6):直接呼叫 AI 主機,位址只從設定讀(AGENT.md §7.4)
 *   LLM_URL 空白 = 不提供 AI 分析 / 問答 / 外部 IP 自動學習(API 回 409 NETOPS_AI_DISABLED);QDRANT_URL 空白 = 不使用向量庫
 */
export interface AiConfig {
  llm: { url: string; model: string; apiKey: string; timeoutMs: number };
  vector: { url: string; apiKey: string; collection: string; embedUrl: string };
  /**
   * 是否把筆記寫進向量庫(VECTOR_SYNC=1)。預設關閉:舊版 IIS 仍在同步同一個 collection(NetOpsKb),
   * 兩邊都同步會互相刪除對方的筆記;關閉時只做語意搜尋(與舊版不同,D18 切換時再開)
   */
  vectorSync: boolean;
  /** 外部 IP 自動學習(D10):每天幾點自動跑(-1 = 不自動,預設)、看最近幾天、一次最多查幾個新 IP、查過的 IP 幾天內不重查 */
  ipLearn: { hour: number; days: number; max: number; ttlDays: number };
  /**
   * AI 分析、問答、外部 IP 學習的資料來源(NETOPS_AI_SOURCE;IMPL-PLAN AC2、ARCHITECTURE D44):
   * clickhouse = 查 ClickHouse;ftp = 舊路徑(FTP 摘要與原始 log 掃描)。需求方 2026-11-13 AQ4「Keep old path」:
   * 正式區在 C6(正式區 ClickHouse)之前沿用 ftp。未設定時依部署區:test 為 clickhouse,prod 與 dev 為 ftp(對正式區安全的值)
   */
  source: 'clickhouse' | 'ftp';
  /**
   * AI 每日摘要(IMPL-PLAN AC7;NETOPS_AI_DAILY_SUMMARY):每天對帳與每日同步(AC1)之後,自動產生前一天的摘要(流量總覽顯示)。
   * 未設定時依部署區:test 開;prod 與 dev 關(正式區 C6 之前沒有 ClickHouse,C6 後再開)。另外要有 LLM_URL 與自動對帳才會跑
   */
  dailySummary: boolean;
  /** 戰情室 AI 每小時分析(WR-3;NETOPS_AI_HOURLY,預設開;沒有 LLM_URL 時不跑) */
  hourly: boolean;
  /** 每次送給 AI 的知識庫筆記最多幾個字(同舊版 KB_MAX_CHARS) */
  kbMaxChars: number;
  /** 同時進行的 AI 串流上限:全系統、每人(超過回 429,不回 5xx;S0 報告 §3.6) */
  maxStreams: number;
  maxStreamsPerUser: number;
}

export interface Config {
  gateway: GatewayEnv;
  /** giga-observe 監控(MONITOR_URL、MONITOR_API_KEY_FILE;dev 預設關閉) */
  monitor: MonitorEnv;
  port: number;
  logLevel: string;
  /** 資料目錄(摘要、統計、AD 事件、知識庫);只經 infra/store 存取(ARCHITECTURE D8) */
  dataDir: string;
  /** dev 未設定 FTP_HOST 時為 null(FTP 相關功能回 503);test / prod 必填 */
  ftp: FtpConfig | null;
  /** 明細查詢:一次最多幾筆、最多掃描幾秒(工作模式,ARCHITECTURE D6) */
  search: { limit: number; seconds: number };
  ai: AiConfig;
  /** PA 即時監控的 netops-redis(R1,只讀);dev 未設定時為 null(即時監控回 424 / unavailable),test / prod 必填 */
  redisUrl: string | null;
  /** 戰情室離線 GeoIP 資料庫(DB-IP Country Lite .mmdb,WARROOM-PLAN Q2);映像內預設 /app/geoip/dbip-country-lite.mmdb,未設定為 null(國家欄位停用) */
  geoipDb: string | null;
  /**
   * netops-clickhouse 唯讀查詢(C3,帳號 netops_reader)。PA 總覽、安全事件、明細只查 ClickHouse(ARCHITECTURE D43),
   * test / prod 必填;dev 未設定時為 null(這些 API 回 503)
   */
  clickhouse: { url: string; user: string; password: string; timeoutMs: number } | null;
  /** ClickHouse 每小時摘要(總覽排行用):保留 / 補建幾天、每幾分鐘檢查一次(0 = 不建) */
  chSummary: { days: number; minutes: number };
  /**
   * FTP 與 ClickHouse 每日對帳(C3,D43):每天幾點幾分(台灣時間,當天的第幾分鐘)開始對帳前 3 天,FTP 檔還沒有時之後每 10 分鐘再試;
   * -1 = 不自動(仍可手動)。NETOPS_RECON_TIME=HH:MM(預設 08:10,需求方 2026-11-13 決定);舊的 NETOPS_RECON_HOUR 仍可用
   */
  reconAt: number;
  /** 對帳發現缺口時自動送補漏(NETOPS_RECON_AUTO_BACKFILL,預設開;0 關閉) */
  reconAutoBackfill: boolean;
  /** FTP 上 PA log 保留天數(NETOPS_FTP_RETENTION_DAYS,預設 10):期限內的缺口每天自動補,超過期限仍有缺口記 warn */
  ftpRetentionDays: number;
  /**
   * 對帳後每日同步解密、GlobalProtect、User-ID 與 AD(IMPL-PLAN AC1;NETOPS_DAILY_SYNC,預設開;0 關閉)。
   * 跟著自動對帳跑:NETOPS_RECON_TIME=-1 或沒有 ClickHouse(不對帳)時也不跑
   */
  dailySync: boolean;
  /**
   * ClickHouse 原始表保留天數(V-a 時段明細的熱 / 冷分界,docs/VIZ-RULES-DESIGN.md §4.3.1)。要和 deploy/clickhouse/apply-schema.sh 一致:
   * 正式區 TRAFFIC 30、威脅 90(CQ12);測試區與本機 3。NETOPS_TTL_TRAFFIC_DAYS / _THREAT_DAYS 可覆寫
   */
  paTtlDays: { traffic: number; threat: number };
  /** 冷明細(C4,帳號 netops_cold);NETOPS_ARCHIVE_ENABLED 不是 1 時為 null(冷路由回 409 NETOPS_COLD_ARCHIVE_DISABLED) */
  clickhouseCold: { url: string; user: string; password: string; timeoutMs: number } | null;
  /**
   * AD 事件與目錄同步(AD-3 / AO-2c;docs/AD-AGENT-PLAN.md §5、docs/AD-OBJECT-VPN-PLAN.md §5.1、§8):
   *   source:AD 總覽、明細、匯出、AI 問答的資料來源(NETOPS_AD_SOURCE=clickhouse|ftp;未設定一律 ftp,需求方 2026-11-24 D3)。
   *     clickhouse 時必須有 ClickHouse 設定,否則啟動失敗
   *   heartbeatStaleSec / heartbeatOfflineSec:DC Agent 心跳多久沒更新顯示「停止更新」/ 判定離線(AD3:AD_HEARTBEAT_STALE_SEC=90、AD_HEARTBEAT_OFFLINE_SEC=180)
   *   ttlDays:ad_events 保留天數(對帳與補漏只做保留期內的日子;NETOPS_TTL_AD_DAYS,同 apply-schema.sh:正式區 90、其他 14;需求方 2026-12-01 測試區 3 → 14 天)
   *   dirSegmentTimeoutMin:目錄快照分段未收齊逾時(分鐘,NETOPS_AD_DIR_SEGMENT_TIMEOUT_MIN,預設 30)
   *   dirDeleteDropThresholdPct:完整快照物件數減少超過此比例(%)時不標刪除並記 warning(NETOPS_AD_DIR_DELETE_DROP_THRESHOLD_PCT,預設 20)
   *   dirResyncCooldownSec:立即同步冷卻秒數(NETOPS_AD_DIR_RESYNC_COOLDOWN_SEC,預設 300)
   */
  ad: {
    source: 'clickhouse' | 'ftp';
    heartbeatStaleSec: number;
    heartbeatOfflineSec: number;
    ttlDays: number;
    dirSegmentTimeoutMin: number;
    dirDeleteDropThresholdPct: number;
    dirResyncCooldownSec: number;
    /** 網域帳號鎖定持續分鐘數(Q16;0 = 需管理員手動解鎖;預設 30) */
    dirLockoutDurationMin: number;
    /** 久未登入 / 久未使用 VPN 預設天數(Q5,下限 30;預設 90) */
    dirStaleDays: number;
    /** 預設 VPN 群組 OU 路徑(預設 "VPN Group") */
    dirVpnOu: string;
    /** 視為「離職」的 OU 名稱關鍵字清單(預設 ["離職員工", "離職"]) */
    dirResignedOus: string[];
    /** 健康檢查特權群組名稱清單 */
    dirPrivilegedGroups: string[];
    /** V3-⑤ 高權限 VPN 群組名稱樣式(支援 * 萬用字元;Q6) */
    dirHighPrivVpnGroups: string[];
    /** NetBIOS 前綴 → AD DNS 網域對照(§5.3;例 { gsmctw: 'gsmc.com.tw', wholesun: 'wholesun.com.tw' }) */
    dirNetbiosMap: Record<string, string>;
    /** M5(§5.3):VPN 基本權限規則允許的目的 IP / 物件名稱清單(DC 與 SmartIT) */
    dirVpnBaseDestinations: string[];
    /** M5(§5.3):已知 VPN 基本權限群組名稱清單(不分大小寫精確比對) */
    dirVpnBaseGroups: string[];
    /** P2:Windows 內建 / 預設群組名稱(位於 CN=Builtin、CN=Users 時說明不套密碼遮罩;NETOPS_AD_BUILTIN_GROUPS 覆寫) */
    dirBuiltinGroups: string[];
  };
  /**
   * VPN 連線紀錄(VP-2;docs/VPN-REPORT-PLAN.md §4):
   *   gpTtlDays:pa_globalprotect 保留天數(只重算保留期內的日子;NETOPS_TTL_GP_DAYS,同 apply-schema.sh TTL_GP:正式區 365、其他 3)
   *   keepDays:vpn_session 保留天數(NETOPS_VPN_SESSION_KEEP_DAYS,預設與下限 1096 ≈ 3 年,需求方 2026-12-09 Q2;gpTtlDays 必須小於它)
   */
  vpn: { gpTtlDays: number; keepDays: number };
  /**
   * 群暉 NAS Syslog(NS-7 / NS-8;docs/NAS-SYSLOG-PLAN.md §4.3、!333 需求方決定、!335 M3):
   *   eventsTtlDays:nas_events 保留天數(正式區 90、測試區 3,下限 2;必須和 apply-schema.sh 的 T_NAS_EV 一致)
   *   fileOpsTtlDays:nas_file_ops 保留天數(正式區 30、測試區 2,下限 2;必須和 apply-schema.sh 的 T_NAS_FO 一致)
   */
  nas: { eventsTtlDays: number; fileOpsTtlDays: number };
  /**
   * SmartIT / NaNa 比對(AV-1;AD-VIZ-PLAN §4.2):SMARTIT_DB_HOST 未設定時為 null(功能關閉,API 回 NETOPS_SMARTIT_DISABLED)。
   * 有主機但帳號或密碼(SMARTIT_DB_PASSWORD_FILE)缺少 / 讀不到時也關閉並寫啟動提醒,**不讓啟動失敗**(主機 3 尚未設定)。
   * syncHour:每天幾點(台灣時間)自動比對(SMARTIT_SYNC_HOUR,預設 7;-1 = 不自動,仍可手動)
   */
  smartit: { db: SmartItDbConfig; syncHour: number } | null;
  /**
   * NetOps 自有 SQL Server(DB-1;docs/DATABASE.md、ARCHITECTURE D51):事件單、每日統計、管理報告。
   * NETOPS_DB_HOST 未設定時為 null(dev / 尚未啟用時事件單與報告 API 回 424 NETOPS_DB_UNAVAILABLE,不影響 PA / AD)。
   * 正式區只接受 NETOPS_DB_PASSWORD_FILE,設定明文 NETOPS_DB_PASSWORD 啟動失敗(AGENT.md §6)。
   */
  db: NetOpsDbConfig | null;
  /**
   * SmartIT 端點健康、網通 / IT 專區與微軟已知問題設定(P1 / P3–P6):
   *   - zone: 網通 / IT 部門代碼(NETOPS_ENDPOINT_ZONE_DEPT_CODES)與電腦名稱規則(NETOPS_ENDPOINT_ZONE_NAME_PATTERNS),預設空陣列(未設定)
   *   - health: 硬碟 / 記憶體 / SSD 門檻與公司標準防毒 antivirus_sort 清單,皆有預設值
   *   - knownIssues: 微軟 Release Health 已知問題來源 URL、抓取間隔、逾時、回應大小上限
   */
  endpoints: {
    zone: EndpointZoneConfig;
    health: EndpointHealthRules;
    knownIssues: KnownIssuesConfig;
    kbCatalog: MsrcCatalogConfig;
    audit: { bulkUploadMbPerDay: number };
  };
  /** 啟動時要寫進服務日誌的設定提醒(例:不再使用的設定);不含機密 */
  startupWarnings?: string[];
}

/**
 * CLICKHOUSE_URL:test / prod 必填(PA 查詢只用 ClickHouse);有設定時密碼(CLICKHOUSE_PASSWORD_FILE)必填;
 * 帳號預設 netops_reader(唯讀,手冊 §10.2)
 */
function loadClickHouse(env: NodeJS.ProcessEnv, gwEnv: GwEnv): Config['clickhouse'] {
  const u = url(env, 'CLICKHOUSE_URL');
  if (!u) {
    if (gwEnv !== 'dev') throw new GatewayEnvError(`${gwEnv} 缺少必要設定:CLICKHOUSE_URL`);
    return null;
  }
  const password = readSecret(env, 'CLICKHOUSE_PASSWORD', gwEnv);
  if (!password) throw new GatewayEnvError('有設定 CLICKHOUSE_URL 時必須設定 CLICKHOUSE_PASSWORD_FILE');
  const user = str(env, 'CLICKHOUSE_USER', 'netops_reader');
  if (!/^[\w-]{1,64}$/.test(user)) throw new GatewayEnvError(`CLICKHOUSE_USER 只能是英數、底線與 -:${user}`);
  return { url: u, user, password, timeoutMs: int(env, 'CLICKHOUSE_TIMEOUT_MS', 30000, 1000, 120000) };
}

/** 空字串視同未設定(Compose 的 ${X:-} 會傳空字串) */
const str = (env: NodeJS.ProcessEnv, key: string, fallback = ''): string => env[key]?.trim() || fallback;

/** FTP 路徑:一律以 / 開頭、結尾不帶 /(根目錄為 /);.. 先正規化掉 */
export const ftpPath = (p: string): string => path.posix.normalize('/' + p.replace(/\\/g, '/')).replace(/\/+$/, '') || '/';

/** 是否在 root 之下(含 root 本身) */
const under = (p: string, root: string) => root === '/' || p === root || p.startsWith(root + '/');

/** 整數設定;不是整數或超出範圍時啟動失敗 */
function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new GatewayEnvError(`${key} 必須是 ${min}–${max} 的整數:${raw}`);
  return n;
}

/** 開關(有預設值):沒設定時用 fallback,其他同 bool */
function boolDefault(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  return str(env, key) ? bool(env, key) : fallback;
}

/** 對帳預設 08:10(需求方 2026-11-13 決定) */
export const DEFAULT_RECON_AT = 8 * 60 + 10;

/**
 * 每天自動對帳的時間(當天的第幾分鐘;-1 = 不自動):
 * NETOPS_RECON_TIME=HH:MM 或 -1 優先;沒有時用舊的 NETOPS_RECON_HOUR(整點,-1 = 不自動);都沒有為 08:10。格式錯誤啟動失敗
 */
export function loadReconAt(env: NodeJS.ProcessEnv): number {
  const raw = str(env, 'NETOPS_RECON_TIME');
  if (raw) {
    if (raw === '-1') return -1;
    const m = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) throw new GatewayEnvError(`NETOPS_RECON_TIME 必須是 HH:MM(00:00–23:59)或 -1:${raw}`);
    return Number(m[1]) * 60 + Number(m[2]);
  }
  if (str(env, 'NETOPS_RECON_HOUR')) {
    const h = int(env, 'NETOPS_RECON_HOUR', 8, -1, 23);
    return h < 0 ? -1 : h * 60;
  }
  return DEFAULT_RECON_AT;
}

/** 開關:只接受 1 / 0 / true / false,其他值啟動失敗(避免寫錯時悄悄關掉加密) */
function bool(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = str(env, key).toLowerCase();
  if (!raw || raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  throw new GatewayEnvError(`${key} 只能是 1 / 0 / true / false:${raw}`);
}

/**
 * 機密:<NAME>_FILE 優先;dev / test 可用明文 <NAME>,正式區只接受 _FILE。
 * 讀不到檔案時啟動失敗(訊息不含機密內容)。
 */
export function readSecret(env: NodeJS.ProcessEnv, name: string, gwEnv: GwEnv): string {
  // 正式區連同時設定明文也拒絕:明文會留在容器環境變數(docker inspect 看得到)
  if (str(env, name) && gwEnv === 'prod') throw new GatewayEnvError(`正式區不可用 ${name} 明文設定,請改用 ${name}_FILE(Docker secret)`);
  const file = str(env, `${name}_FILE`);
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch (err) {
      throw new GatewayEnvError(`無法讀取 ${name}_FILE:${(err as NodeJS.ErrnoException).code ?? 'ERROR'}`);
    }
  }
  return str(env, name);
}

export function loadFtp(env: NodeJS.ProcessEnv, gwEnv: GwEnv): FtpConfig | null {
  const host = str(env, 'FTP_HOST');
  const user = str(env, 'FTP_USER');
  const password = readSecret(env, 'FTP_PASSWORD', gwEnv);
  if (gwEnv !== 'dev') {
    const missing = [!host && 'FTP_HOST', !user && 'FTP_USER', !password && 'FTP_PASSWORD_FILE'].filter(Boolean);
    if (missing.length) throw new GatewayEnvError(`${gwEnv} 缺少必要設定:${missing.join('、')}`);
  }
  if (!host) return null;
  const pattern = str(env, 'FTP_PATTERN', '\\.(csv|log|txt|gz)$');
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'i');
  } catch {
    throw new GatewayEnvError(`FTP_PATTERN 不是正確的正規表示式:${pattern}`);
  }
  const root = ftpPath(str(env, 'FTP_ROOT', '/'));
  const eventDirs = Object.fromEntries(
    Object.entries(EVENT_DIR_ENV).map(([type, [key, def]]) => {
      const v = str(env, key, def);
      return [type, v === '-' ? '' : ftpPath(v)];
    }),
  ) as Record<EventType, string>;
  const logDir = ftpPath(str(env, 'FTP_LOG_DIR', root));
  const adDir = ftpPath(str(env, 'FTP_AD_DIR', '/AD_Log_Backup'));
  // 所有匯入目錄都要在可瀏覽的根目錄之下,否則畫面看不到、刪除也找不到
  const dirs: [string, string][] = [['FTP_LOG_DIR', logDir], ['FTP_AD_DIR', adDir], ...Object.entries(EVENT_DIR_ENV).map(([t, [key]]): [string, string] => [key, eventDirs[t as EventType]])];
  const outside = dirs.filter(([, dir]) => dir && !under(dir, root));
  if (outside.length) throw new GatewayEnvError(`${outside.map(([k]) => k).join('、')} 必須在 FTP_ROOT(${root})之下`);
  const tlsInsecure = bool(env, 'FTP_TLS_INSECURE');
  if (tlsInsecure && gwEnv === 'prod') throw new GatewayEnvError('正式區不可設定 FTP_TLS_INSECURE');
  return {
    host,
    port: int(env, 'FTP_PORT', 21, 1, 65535),
    user,
    password,
    secure: bool(env, 'FTP_SECURE'),
    tlsInsecure,
    root,
    logDir,
    pattern: re,
    eventDirs,
    adDir,
    maxConnections: int(env, 'FTP_MAX_CONNECTIONS', 1, 1, 6),
    syncMinutes: int(env, 'FTP_SYNC_MINUTES', 0, 0, 1440),
  };
}

/** http(s) URL,結尾的 / 拿掉;空字串 = 未設定;格式錯誤啟動失敗 */
function url(env: NodeJS.ProcessEnv, key: string): string {
  const raw = str(env, key).replace(/\/+$/, '');
  if (!raw) return '';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new GatewayEnvError(`${key} 不是正確的網址:${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new GatewayEnvError(`${key} 只接受 http / https:${raw}`);
  if (u.username || u.password) throw new GatewayEnvError(`${key} 不可帶帳密,請改用對應的 *_API_KEY_FILE`);
  return raw;
}

function loadAi(env: NodeJS.ProcessEnv, gwEnv: GwEnv): AiConfig {
  const llmUrl = url(env, 'LLM_URL');
  const qdrantUrl = url(env, 'QDRANT_URL');
  const embedUrl = url(env, 'EMBED_URL');
  // 只設 Qdrant 沒設 embedding 時,語意搜尋一定失敗;啟動就擋下(舊版預設寫死 .45:8081)
  if (qdrantUrl && !embedUrl) throw new GatewayEnvError('有設定 QDRANT_URL 時必須設定 EMBED_URL');
  const collection = str(env, 'QDRANT_COLLECTION', 'NetOpsKb');
  if (!/^[\w-]{1,64}$/.test(collection)) throw new GatewayEnvError(`QDRANT_COLLECTION 只能是英數、底線與 -:${collection}`);
  return {
    llm: { url: llmUrl, model: str(env, 'LLM_MODEL'), apiKey: readSecret(env, 'LLM_API_KEY', gwEnv), timeoutMs: int(env, 'LLM_TIMEOUT_MS', 300000, 10000, 600000) },
    vector: { url: qdrantUrl, apiKey: readSecret(env, 'QDRANT_API_KEY', gwEnv), collection, embedUrl },
    vectorSync: bool(env, 'VECTOR_SYNC'),
    ipLearn: { hour: int(env, 'IPLEARN_HOUR', -1, -1, 23), days: int(env, 'IPLEARN_DAYS', 7, 1, IPLEARN_MAX_DAYS), max: int(env, 'IPLEARN_MAX', 150, 1, 500), ttlDays: int(env, 'IPLEARN_TTL_DAYS', 90, 1, 3650) },
    source: loadAiSource(env, gwEnv),
    dailySummary: boolDefault(env, 'NETOPS_AI_DAILY_SUMMARY', gwEnv === 'test'),
    hourly: boolDefault(env, 'NETOPS_AI_HOURLY', true),
    kbMaxChars: int(env, 'KB_MAX_CHARS', 20000, 1000, 200000),
    maxStreams: int(env, 'AI_MAX_STREAMS', 6, 1, 50),
    maxStreamsPerUser: int(env, 'AI_MAX_STREAMS_PER_USER', 2, 1, 10),
  };
}

/** 外部 IP 學習最多看幾天(AC2:改查 ClickHouse 原始 TRAFFIC 後上限 30,原 60;需求方 2026-11-13) */
export const IPLEARN_MAX_DAYS = 30;

/** NETOPS_AI_SOURCE:clickhouse / ftp;其他值啟動失敗 */
export function loadAiSource(env: NodeJS.ProcessEnv, gwEnv: GwEnv): 'clickhouse' | 'ftp' {
  const v = str(env, 'NETOPS_AI_SOURCE').toLowerCase();
  if (!v) return gwEnv === 'test' ? 'clickhouse' : 'ftp';
  if (v !== 'clickhouse' && v !== 'ftp') throw new GatewayEnvError(`NETOPS_AI_SOURCE 只能是 clickhouse 或 ftp:${v}`);
  return v;
}

/** netops-redis 位址(R1):test / prod 必填;只接受 redis:// 或 rediss:// */
function loadRedisUrl(env: NodeJS.ProcessEnv, gwEnv: GwEnv): string | null {
  const url = str(env, 'REDIS_URL');
  if (!url) {
    if (gwEnv !== 'dev') throw new GatewayEnvError(`${gwEnv} 缺少必要設定:REDIS_URL`);
    return null;
  }
  if (!/^rediss?:\/\//.test(url)) throw new GatewayEnvError('REDIS_URL 必須以 redis:// 或 rediss:// 開頭');
  return url;
}

/** 資料目錄:test / prod 必填且為絕對路徑;dev 未設定時用本機暫存目錄(AGENT.md §6) */
function loadDataDir(env: NodeJS.ProcessEnv, gwEnv: GwEnv): string {
  const dir = str(env, 'NETOPS_DATA_DIR');
  if (!dir) {
    if (gwEnv !== 'dev') throw new GatewayEnvError(`${gwEnv} 缺少必要設定:NETOPS_DATA_DIR`);
    return path.join(os.tmpdir(), 'giga-netops-dev');
  }
  if (!path.isAbsolute(dir)) throw new GatewayEnvError(`NETOPS_DATA_DIR 必須是絕對路徑:${dir}`);
  return path.resolve(dir);
}

/** SmartIT 比對設定(見 Config.smartit);缺設定時回 null 並把原因加到 warnings(不含機密) */
export function loadSmartIt(env: NodeJS.ProcessEnv, gwEnv: GwEnv, warnings: string[]): Config['smartit'] {
  // 正式區用明文密碼是設定錯誤(不是缺少),照其他機密的規則啟動失敗;沒設主機也要擋(Gemini 審查 L2)
  if (gwEnv === 'prod' && str(env, 'SMARTIT_DB_PASSWORD')) readSecret(env, 'SMARTIT_DB_PASSWORD', gwEnv);
  const host = str(env, 'SMARTIT_DB_HOST');
  if (!host) return null;
  const encrypt = boolDefault(env, 'SMARTIT_DB_ENCRYPT', true);
  const trustServerCertificate = boolDefault(env, 'SMARTIT_DB_TRUST_SERVER_CERT', true);
  // 正式區一定要加密(設定錯誤不是缺少,密碼檔還沒建也擋;CI 的 grep 只是提早失敗;security-auditor 複審 L-a)
  if (gwEnv === 'prod' && !encrypt) throw new GatewayEnvError('正式區 SMARTIT_DB_ENCRYPT 不可為 0(SmartIT 連線要加密)');
  let password = '';
  try {
    password = readSecret(env, 'SMARTIT_DB_PASSWORD', gwEnv);
  } catch (err) {
    warnings.push(`SmartIT 比對未啟用:${(err as Error).message}`);
    return null;
  }
  const user = str(env, 'SMARTIT_DB_USER');
  const missing = [!user && 'SMARTIT_DB_USER', !password && 'SMARTIT_DB_PASSWORD_FILE'].filter(Boolean);
  if (missing.length) {
    warnings.push(`SmartIT 比對未啟用:缺少 ${missing.join('、')}`);
    return null;
  }
  // 啟動提醒(不含機密):伺服器換成公司 CA 憑證後要改回驗證(Gemini 審查 L2)
  if (!encrypt) warnings.push('SmartIT 連線未加密(SMARTIT_DB_ENCRYPT=0):帳號密碼與資料以明文傳送,請改回 1');
  else if (trustServerCertificate) warnings.push('SmartIT 連線不驗證伺服器憑證(SMARTIT_DB_TRUST_SERVER_CERT=1,自簽憑證);換成公司 CA 憑證後請設 0');
  return {
    db: {
      host,
      port: int(env, 'SMARTIT_DB_PORT', 1433, 1, 65535),
      user,
      password,
      smartitDb: str(env, 'SMARTIT_DB_NAME', 'SmartIT'),
      nanaDb: str(env, 'NANA_DB_NAME', 'NaNa'),
      encrypt,
      trustServerCertificate,
      connectTimeoutMs: int(env, 'SMARTIT_DB_CONNECT_TIMEOUT_MS', 15000, 1000, 60000),
      requestTimeoutMs: int(env, 'SMARTIT_DB_REQUEST_TIMEOUT_MS', 30000, 1000, 120000),
    },
    syncHour: int(env, 'SMARTIT_SYNC_HOUR', 7, -1, 23),
  };
}

/**
 * VPN 連線紀錄(VP-2):keepDays 至少 1096(3 年,Q2;設錯會在當天刪掉人資紀錄,資安審查 M2),
 * 且 ClickHouse 保留天數要小於 keepDays(否則已刪的日子會從 ClickHouse 重算寫回)
 */
function loadVpn(env: NodeJS.ProcessEnv, gwEnv: string): Config['vpn'] {
  const gpTtlDays = int(env, 'NETOPS_TTL_GP_DAYS', gwEnv === 'prod' ? 365 : 3, 1, 3650);
  const keepDays = int(env, 'NETOPS_VPN_SESSION_KEEP_DAYS', 1096, 1096, 3650);
  if (gpTtlDays >= keepDays) throw new Error(`NETOPS_TTL_GP_DAYS(${gpTtlDays})必須小於 NETOPS_VPN_SESSION_KEEP_DAYS(${keepDays})`);
  return { gpTtlDays, keepDays };
}

function nasTtlDays(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n > 3650) throw new GatewayEnvError(`${key} 必須是 2–3650 的整數:${raw}`);
  if (n < 2) {
    throw new GatewayEnvError(
      `${key} 下限為 2(目前 ${raw}):歸檔只處理 today −(保留天數 − 1)之前的日子,保留天數 1 會永遠不歸檔`,
    );
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd?: string): Config {
  const gateway = loadGatewayEnv(env, cwd);
  // 服務代碼同時是內部 Token 的 aud;設錯會讓所有請求 401,啟動時就擋下
  if (gateway.serviceCode !== SERVICE_CODE) throw new Error(`SERVICE_CODE 必須是 ${SERVICE_CODE}:${gateway.serviceCode}`);
  const port = Number(env.PORT ?? DEFAULT_PORT);
  if (!isGatewayPort(port)) throw new Error(`PORT 必須在 51200–51300(BACKEND-GUIDE.md §3):${env.PORT}`);
  const ai = loadAi(env, gateway.gwEnv);
  const ftp = loadFtp(env, gateway.gwEnv);
  const startupWarnings: string[] = [];
  const clickhouse = loadClickHouse(env, gateway.gwEnv);
  // AC7(IMPL-PLAN):FTP 定時同步只剩 NETOPS_AI_SOURCE=ftp(正式區 C6 之前的 AI 舊路徑,AQ4「Keep old path」)用得到;
  // clickhouse 來源時 PA 查詢走 ClickHouse、解密 / GlobalProtect / User-ID / AD 由每日同步(AC1)匯入,FTP_SYNC_MINUTES 不再使用
  if (ftp && ai.source === 'clickhouse' && ftp.syncMinutes > 0) {
    startupWarnings.push(`FTP_SYNC_MINUTES=${ftp.syncMinutes} 在 NETOPS_AI_SOURCE=clickhouse 時不使用(已改由對帳後每日同步),請從 .env 移除`);
    ftp.syncMinutes = 0;
  }
  return {
    gateway,
    monitor: loadMonitorEnv(gateway.gwEnv, env),
    port,
    logLevel: env.LOG_LEVEL ?? (gateway.gwEnv === 'dev' ? 'debug' : 'info'),
    dataDir: loadDataDir(env, gateway.gwEnv),
    ftp,
    // 掃描秒數上限 600:工作模式不受路由逾時限制,但仍要有上限(AGENT.md §7.3)
    search: { limit: int(env, 'PA_SEARCH_LIMIT', 2000, 1, 10000), seconds: int(env, 'PA_SEARCH_SECONDS', 180, 10, 600) },
    ai,
    redisUrl: loadRedisUrl(env, gateway.gwEnv),
    geoipDb: str(env, 'GEOIP_DB') || null,
    clickhouse,
    // 正式區 TRAFFIC 保留 30 天(CQ12);測試區 TTL 3 天,多的天數只是查不到
    chSummary: { days: int(env, 'NETOPS_CH_SUMMARY_DAYS', 30, 1, 92), minutes: int(env, 'NETOPS_CH_SUMMARY_MINUTES', 5, 0, 60) },
    // 需求方 2026-11-13 決定 08:10 開始(PA 前一天的匯出檔實測約 07:45 才出現在 FTP);FTP 檔還沒有時每 10 分鐘再試(reconcile.ts)
    reconAt: loadReconAt(env),
    reconAutoBackfill: boolDefault(env, 'NETOPS_RECON_AUTO_BACKFILL', true),
    ftpRetentionDays: int(env, 'NETOPS_FTP_RETENTION_DAYS', 10, 1, 30),
    // 需求方 2026-11-13 決定「每天對帳後一併同步」(AC1):這四類不進 ClickHouse,FTP 只留 10 天
    dailySync: boolDefault(env, 'NETOPS_DAILY_SYNC', true),
    paTtlDays: loadPaTtlDays(env, gateway.gwEnv),
    clickhouseCold: loadClickHouseCold(env, gateway.gwEnv),
    ad: loadAd(env, gateway.gwEnv, Boolean(clickhouse)),
    vpn: loadVpn(env, gateway.gwEnv),
    nas: {
      eventsTtlDays: nasTtlDays(env, 'NETOPS_TTL_NAS_EVENTS_DAYS', gateway.gwEnv === 'prod' ? 90 : 3),
      fileOpsTtlDays: nasTtlDays(env, 'NETOPS_TTL_NAS_FILE_OPS_DAYS', gateway.gwEnv === 'prod' ? 30 : 2),
    },
    smartit: loadSmartIt(env, gateway.gwEnv, startupWarnings),
    db: loadNetOpsDb(env, gateway.gwEnv, startupWarnings),
    endpoints: loadEndpointsConfig(env, startupWarnings),
    startupWarnings,
  };
}

/**
 * NetOps 自有 SQL Server 設定(DB-1;docs/DATABASE.md、企劃 §3.6)。
 *   - 正式區設定明文 NETOPS_DB_PASSWORD 一律啟動失敗(即使未設主機也擋)
 *   - NETOPS_DB_HOST 空白時回 null(功能未啟用,API 回 424 NETOPS_DB_UNAVAILABLE,不影響 PA / AD)
 *   - 連線逾時上限 5000ms(企劃 §3.6),避免累積 BFF 斷路器失敗
 */
export function loadNetOpsDb(env: NodeJS.ProcessEnv, gwEnv: GwEnv, warnings: string[]): NetOpsDbConfig | null {
  if (gwEnv === 'prod' && str(env, 'NETOPS_DB_PASSWORD')) readSecret(env, 'NETOPS_DB_PASSWORD', gwEnv);
  const host = str(env, 'NETOPS_DB_HOST');
  if (!host) return null;
  let password = '';
  try {
    password = readSecret(env, 'NETOPS_DB_PASSWORD', gwEnv);
  } catch (err) {
    if (gwEnv !== 'dev') throw err;
    warnings.push(`NetOps 資料庫未啟用:${(err as Error).message}`);
    return null;
  }
  const database = str(env, 'NETOPS_DB_NAME');
  const user = str(env, 'NETOPS_DB_USER');
  const missing = [!database && 'NETOPS_DB_NAME', !user && 'NETOPS_DB_USER', !password && 'NETOPS_DB_PASSWORD_FILE'].filter(Boolean);
  if (missing.length) {
    if (gwEnv !== 'dev') throw new GatewayEnvError(`${gwEnv} 已設定 NETOPS_DB_HOST,但缺少必要設定:${missing.join('、')}`);
    warnings.push(`NetOps 資料庫未啟用:缺少 ${missing.join('、')}`);
    return null;
  }
  return {
    host,
    port: int(env, 'NETOPS_DB_PORT', 1433, 1, 65535),
    database,
    user,
    password,
    connectTimeoutMs: int(env, 'NETOPS_DB_CONNECT_TIMEOUT_MS', 5000, 500, 5000),
    requestTimeoutMs: int(env, 'NETOPS_DB_REQUEST_TIMEOUT_MS', 15000, 1000, 60000),
  };
}

/** AD 目錄預設設定(AO-3 / AO-4;docs/AD-OBJECT-VPN-PLAN.md §5.3、§6、§7、§11 Q5/Q6/Q16) */
export const DEFAULT_AD_RESIGNED_OUS = ['離職員工', '離職'] as const;
export const DEFAULT_AD_PRIVILEGED_GROUPS = [
  'Domain Admins',
  'Enterprise Admins',
  'Schema Admins',
  'Administrators',
  'Account Operators',
  'Backup Operators',
  'Server Operators',
] as const;
export const DEFAULT_AD_HIGH_PRIV_VPN_GROUPS = ['VPN-*-ALL', 'VPN-*-mgmt', 'VPN-*-RDP', 'VPN-*-Special'] as const;
export const DEFAULT_AD_NETBIOS_MAP: Readonly<Record<string, string>> = {
  gsmctw: 'gsmc.com.tw',
  wholesun: 'wholesun.com.tw',
};
/** M5(§5.3):預設 VPN-GSMC-default to GSMCAD 基本權限目的(GSMC-DC1/2/3 與 SmartIT 伺服器) */
export const DEFAULT_AD_VPN_BASE_DESTINATIONS = [
  '10.10.130.3',
  '10.10.130.4',
  '10.10.130.5',
  '10.10.130.190',
  'GSMCAD',
  'GSMC-DC1',
  'GSMC-DC2',
  'GSMC-DC3',
] as const;
export const DEFAULT_AD_VPN_BASE_GROUPS = ['VPNuse', 'VPNuse-Ameri', 'vpnuse-wholesun'] as const;

function parseCsvList(raw: string, fallback: readonly string[]): string[] {
  if (!raw) return [...fallback];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseNetbiosMap(raw: string): Record<string, string> {
  if (!raw) return { ...DEFAULT_AD_NETBIOS_MAP };
  const out: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim().toLowerCase();
    const v = part.slice(idx + 1).trim().toLowerCase();
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length ? out : { ...DEFAULT_AD_NETBIOS_MAP };
}

/** NETOPS_AD_SOURCE:clickhouse / ftp(未設定 ftp);其他值、或 clickhouse 卻沒有 CLICKHOUSE_URL 時啟動失敗 */
export function loadAd(env: NodeJS.ProcessEnv, gwEnv: GwEnv, hasClickHouse: boolean): Config['ad'] {
  const v = str(env, 'NETOPS_AD_SOURCE').toLowerCase() || 'ftp';
  if (v !== 'clickhouse' && v !== 'ftp') throw new GatewayEnvError(`NETOPS_AD_SOURCE 只能是 clickhouse 或 ftp:${v}`);
  if (v === 'clickhouse' && !hasClickHouse) throw new GatewayEnvError('NETOPS_AD_SOURCE=clickhouse 時必須設定 CLICKHOUSE_URL');
  const heartbeatStaleSec = int(env, 'AD_HEARTBEAT_STALE_SEC', 90, 15, 3600);
  const heartbeatOfflineSec = int(env, 'AD_HEARTBEAT_OFFLINE_SEC', 180, 30, 86400);
  if (heartbeatOfflineSec <= heartbeatStaleSec) throw new GatewayEnvError('AD_HEARTBEAT_OFFLINE_SEC 必須大於 AD_HEARTBEAT_STALE_SEC');
  return {
    source: v,
    heartbeatStaleSec,
    heartbeatOfflineSec,
    ttlDays: int(env, 'NETOPS_TTL_AD_DAYS', gwEnv === 'prod' ? 90 : 14, 1, 3650),
    dirSegmentTimeoutMin: int(env, 'NETOPS_AD_DIR_SEGMENT_TIMEOUT_MIN', 30, 1, 1440),
    dirDeleteDropThresholdPct: int(env, 'NETOPS_AD_DIR_DELETE_DROP_THRESHOLD_PCT', 20, 1, 100),
    dirResyncCooldownSec: int(env, 'NETOPS_AD_DIR_RESYNC_COOLDOWN_SEC', 300, 30, 3600),
    dirLockoutDurationMin: int(env, 'NETOPS_AD_LOCKOUT_DURATION_MIN', 30, 0, 10080),
    dirStaleDays: int(env, 'NETOPS_AD_STALE_DAYS', 90, 30, 3650),
    dirVpnOu: str(env, 'NETOPS_AD_VPN_OU', 'VPN Group'),
    dirResignedOus: parseCsvList(str(env, 'NETOPS_AD_RESIGNED_OUS'), DEFAULT_AD_RESIGNED_OUS),
    dirPrivilegedGroups: parseCsvList(str(env, 'NETOPS_AD_PRIVILEGED_GROUPS'), DEFAULT_AD_PRIVILEGED_GROUPS),
    dirHighPrivVpnGroups: parseCsvList(str(env, 'NETOPS_AD_HIGH_PRIV_VPN_GROUPS'), DEFAULT_AD_HIGH_PRIV_VPN_GROUPS),
    dirNetbiosMap: parseNetbiosMap(str(env, 'NETOPS_AD_NETBIOS_MAP')),
    dirVpnBaseDestinations: parseCsvList(str(env, 'NETOPS_AD_VPN_BASE_DESTINATIONS'), DEFAULT_AD_VPN_BASE_DESTINATIONS),
    dirVpnBaseGroups: parseCsvList(str(env, 'NETOPS_AD_VPN_BASE_GROUPS'), DEFAULT_AD_VPN_BASE_GROUPS),
    dirBuiltinGroups: parseCsvList(str(env, 'NETOPS_AD_BUILTIN_GROUPS'), DEFAULT_WINDOWS_BUILTIN_GROUPS),
  };
}

/** ClickHouse 原始表保留天數(netops-api 的熱 / 冷分界、netops-ingest 的歸檔重試範圍共用) */
export function loadPaTtlDays(env: NodeJS.ProcessEnv, gwEnv: GwEnv): { traffic: number; threat: number } {
  return {
    traffic: int(env, 'NETOPS_TTL_TRAFFIC_DAYS', gwEnv === 'prod' ? 30 : 3, 1, 3650),
    threat: int(env, 'NETOPS_TTL_THREAT_DAYS', gwEnv === 'prod' ? 90 : 3, 1, 3650),
  };
}

/** 冷歸檔開關(C4):NETOPS_ARCHIVE_ENABLED=1 才歸檔 / 開放冷明細;0 或未設定 = 關閉(冷路由回 409) */
export function archiveEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = str(env, 'NETOPS_ARCHIVE_ENABLED', '0');
  if (v !== '0' && v !== '1') throw new GatewayEnvError(`NETOPS_ARCHIVE_ENABLED 只能是 0 或 1:${v}`);
  return v === '1';
}

/**
 * SmartIT 端點專區與健康門檻設定(P3–P6;皆為非機密、可選設定,未設則用預設值):
 *   - NETOPS_ENDPOINT_ZONE_DEPT_CODES: 逗號 `,` 分隔,結尾 `*` 為前綴比對;未設定用 DEFAULT_ZONE_DEPT_CODES(S18*),設 `-` = 不用部門代碼
 *   - NETOPS_ENDPOINT_ZONE_NAME_PATTERNS: 分號 `;` 分隔(避免正規表示式量詞如 `{1,3}` 內的逗號被切斷);
 *     無效 /regex/ 會在啟動警告列出並略過,不影響服務啟動
 */
const zoneDeptCodes = (raw: string[]): string[] => (raw.length === 0 ? [...DEFAULT_ZONE_DEPT_CODES] : raw.length === 1 && raw[0] === '-' ? [] : raw);

export function loadEndpointsConfig(env: NodeJS.ProcessEnv, warnings: string[] = []): Config['endpoints'] {
  const splitBy = (key: string, sep: string): string[] =>
    str(env, key)
      .split(sep)
      .map((s) => s.trim())
      .filter(Boolean);
  const rawSorts = splitBy('NETOPS_ENDPOINT_AV_STANDARD_SORTS', ',');
  let antivirusStandardSorts: readonly number[] = DEFAULT_HEALTH_RULES.antivirusStandardSorts;
  if (rawSorts.length) {
    const parsed = rawSorts.map((x) => Number(x));
    if (parsed.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new GatewayEnvError(`NETOPS_ENDPOINT_AV_STANDARD_SORTS 必須是逗號分隔的非負整數:${env.NETOPS_ENDPOINT_AV_STANDARD_SORTS}`);
    }
    antivirusStandardSorts = parsed;
  }
  const { valid: namePatterns, invalid: invalidPatterns } = validateNamePatterns(splitBy('NETOPS_ENDPOINT_ZONE_NAME_PATTERNS', ';'));
  if (invalidPatterns.length) {
    warnings.push(`NETOPS_ENDPOINT_ZONE_NAME_PATTERNS 含無效正規表示式,已略過:${invalidPatterns.join('、')}`);
  }
  const rawUrls = splitBy('NETOPS_KNOWN_ISSUES_URLS', ',');
  const urls = rawUrls.length ? rawUrls : [...DEFAULT_KNOWN_ISSUES_URLS];
  for (const u of urls) {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new GatewayEnvError(`NETOPS_KNOWN_ISSUES_URLS 含無效網址:${u}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GatewayEnvError(`NETOPS_KNOWN_ISSUES_URLS 只接受 http / https:${u}`);
    }
  }
  const kiEnabledRaw = str(env, 'NETOPS_KNOWN_ISSUES_ENABLED');
  const kiEnabled = kiEnabledRaw ? bool(env, 'NETOPS_KNOWN_ISSUES_ENABLED') : true;
  const kbCatalogEnabledRaw = str(env, 'NETOPS_KB_CATALOG_ENABLED');
  const kbCatalogEnabled = kbCatalogEnabledRaw ? bool(env, 'NETOPS_KB_CATALOG_ENABLED') : true;
  const kbCatalogBaseUrl = str(env, 'NETOPS_KB_CATALOG_BASE_URL', DEFAULT_MSRC_BASE_URL).replace(/\/+$/, '');
  if (!safeMsUrl(kbCatalogBaseUrl)) {
    throw new GatewayEnvError(`NETOPS_KB_CATALOG_BASE_URL 必須是微軟 HTTPS 網域(https://*.microsoft.com):${kbCatalogBaseUrl}`);
  }
  return {
    zone: {
      deptCodes: zoneDeptCodes(splitBy('NETOPS_ENDPOINT_ZONE_DEPT_CODES', ',')),
      namePatterns,
    },
    health: {
      diskLowPct: int(env, 'NETOPS_ENDPOINT_DISK_LOW_PCT', DEFAULT_HEALTH_RULES.diskLowPct, 1, 90),
      memoryLowMb: int(env, 'NETOPS_ENDPOINT_MEMORY_LOW_MB', DEFAULT_HEALTH_RULES.memoryLowMb, 256, 131072),
      ssdLowHealth: int(env, 'NETOPS_ENDPOINT_SSD_LOW_HEALTH', DEFAULT_HEALTH_RULES.ssdLowHealth, 1, 100),
      antivirusStandardSorts,
      rebootDays: int(env, 'NETOPS_ENDPOINT_REBOOT_DAYS', DEFAULT_REBOOT_DAYS, 1, 3650),
      machineAgeYears: int(env, 'NETOPS_ENDPOINT_MACHINE_AGE_YEARS', DEFAULT_MACHINE_AGE_YEARS, 1, 30),
    },
    knownIssues: {
      enabled: kiEnabled,
      urls,
      intervalMs: int(env, 'NETOPS_KNOWN_ISSUES_INTERVAL_MS', DEFAULT_KNOWN_ISSUES_INTERVAL_MS, 60_000, 7 * 86_400_000),
      timeoutMs: int(env, 'NETOPS_KNOWN_ISSUES_TIMEOUT_MS', DEFAULT_KNOWN_ISSUES_TIMEOUT_MS, 1000, 30_000),
      maxBytes: int(env, 'NETOPS_KNOWN_ISSUES_MAX_BYTES', DEFAULT_KNOWN_ISSUES_MAX_BYTES, 16_384, 10 * 1024 * 1024),
    },
    kbCatalog: {
      enabled: kbCatalogEnabled,
      baseUrl: kbCatalogBaseUrl,
      months: int(env, 'NETOPS_KB_CATALOG_MONTHS', DEFAULT_MSRC_MONTHS, 1, 12),
      intervalMs: int(env, 'NETOPS_KB_CATALOG_INTERVAL_MS', DEFAULT_MSRC_INTERVAL_MS, 300_000, 7 * 86_400_000),
      timeoutMs: int(env, 'NETOPS_KB_CATALOG_TIMEOUT_MS', DEFAULT_MSRC_TIMEOUT_MS, 1000, 60_000),
      maxBytes: int(env, 'NETOPS_KB_CATALOG_MAX_BYTES', DEFAULT_MSRC_MAX_BYTES, 65_536, 64 * 1024 * 1024),
      cooldownSec: int(env, 'NETOPS_KB_CATALOG_COOLDOWN_SEC', DEFAULT_MSRC_COOLDOWN_SEC, 10, 3600),
    },
    audit: {
      bulkUploadMbPerDay: int(env, 'NETOPS_AUDIT_BULK_UPLOAD_MB', DEFAULT_BULK_UPLOAD_MB_PER_DAY, 1, 102400),
    },
  };
}

/**
 * 冷明細(C4,帳號 netops_cold:可用 file() 讀 user_files/archive 的 Parquet)。冷歸檔開啟時 CLICKHOUSE_URL 與
 * CLICKHOUSE_COLD_PASSWORD_FILE 必填;關閉時為 null
 */
function loadClickHouseCold(env: NodeJS.ProcessEnv, gwEnv: GwEnv): Config['clickhouseCold'] {
  if (!archiveEnabled(env)) return null;
  const u = url(env, 'CLICKHOUSE_URL');
  if (!u) throw new GatewayEnvError('NETOPS_ARCHIVE_ENABLED=1 時必須設定 CLICKHOUSE_URL');
  const password = readSecret(env, 'CLICKHOUSE_COLD_PASSWORD', gwEnv);
  if (!password) throw new GatewayEnvError('NETOPS_ARCHIVE_ENABLED=1 時必須設定 CLICKHOUSE_COLD_PASSWORD_FILE');
  const user = str(env, 'CLICKHOUSE_COLD_USER', 'netops_cold');
  if (!/^[\w-]{1,64}$/.test(user)) throw new GatewayEnvError(`CLICKHOUSE_COLD_USER 只能是英數、底線與 -:${user}`);
  return { url: u, user, password, timeoutMs: 60_000 };
}
