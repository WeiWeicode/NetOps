/**
 * NS-10 群暉 NAS 跨資料源即時關聯引擎(docs/NAS-SYSLOG-PLAN.md §5.5、§6.2、NQ15、NQ26、D50 ①)。
 *
 * 原則:
 *   - D50 ①:所有關聯(含姓名、部門、電腦使用者)只在回應前即時查詢套用,絕不寫入快取或資料庫。
 *   - 唯讀存取既有資料源:AD 目錄(ad_object)、AD 事件(4625/4771/4776 與 4740)、IP 對照表(ip-names)、
 *     SmartIT(endpoints)、VPN(vpn_session)、PA 流量 / 威脅(ClickHouse)。
 *   - adCorrelationEnabled=false 時不查 AD 4625/4771/4776 失敗(標註「AD 對應未啟用」,不標 dataComplete=false);
 *     但 AD 4740 鎖定與 AD 已停用帳號仍登入 NAS 一律依帳號比對執行,命中已停用帳號仍登入直接升級 critical。
 *   - NQ15:非 GSMCTW 外部網域帳號(如 WHOLESUN\、GSC\、GIGAS*\)標記 externalDomain=true / 「外部網域帳號」。
 *   - NQ26:NF-5 不收集故不做 PA 佐證;PA 流量佐證僅供 NF-6(delete/rename/move),0 bytes/sessions 標示
 *     「PA 看不到（同網段或未經 PA）」(絕不寫「無流量」)。
 *   - 任一關聯來源逾時或失敗:各自獨立 try/catch + 短逾時(預設 2 秒,確保整支 API < 10 秒 D6),
 *     僅對失敗的來源標記 dataComplete=false 並附上來源錯誤碼(如 smartit-unavailable),其餘來源照常回傳。
 */
import type { NasChReader } from '../../infra/clickhouse/nas-reader.js';
import { decodeAdFlags, type AdDirectoryStore } from '../../infra/db/ad-directory.js';
import type { VpnSessionQueryStore, VpnSessionRow } from '../../infra/db/vpn-sessions.js';
import { enrichWithNana, type NanaPeopleLookup } from '../ad-directory/core/nana-enrich.js';
import type { SmartItCrossRefEndpoint, SmartItCrossRefSnapshot } from '../endpoints/service.js';
import type { IpNameService } from '../ip-names/service.js';
import { taipeiDateString } from '../report/rollup.js';
import { escalateSeverity, type NasFinding, type NasFindingSeverity } from './rules.js';
import type { NormalizedNasConfig } from './settings.js';

export interface NasCorrelation {
  account?: {
    domain?: string;
    externalDomain?: boolean;
    displayName?: string;
    department?: string;
    ouPath?: string;
    disabled?: boolean;
    disabledLogin?: boolean;
  };
  endpoint?: {
    ipName?: string;
    department?: string;
    computerName?: string;
    deviceUser?: string;
    deviceAccount?: string;
    userMismatch?: boolean;
    knownSource?: boolean;
  };
  vpn?: {
    isVpn: boolean;
    vpnAccount?: string;
    accountMismatch?: boolean;
    region?: string;
  };
  ad?: {
    correlationEnabled: boolean;
    note?: string;
    failCount?: number;
    eventIds?: number[];
    lockoutCount?: number;
    disabledAccountLogin?: boolean;
  };
  pa?: {
    trafficStatus?: 'observed' | 'not-visible';
    trafficNote?: string;
    bytes?: number;
    sessions?: number;
    threatCount?: number;
    threatNames?: string[];
  };
  flags?: string[];
  notes?: string[];
}

export interface NasCorrelatorDeps {
  reader?: NasChReader | null;
  adDirectory?: Pick<AdDirectoryStore, 'listAllActiveObjects'> | null;
  /** A3 / P2: NaNa 姓名與部門即時補值(共用 ad-directory/core/nana-enrich.ts 的 enrichWithNana;D50 ① 不快取姓名) */
  nanaPeople?: NanaPeopleLookup | null;
  ipNames?: Pick<IpNameService, 'lookup'> | null;
  smartItCrossRef?: (() => Promise<SmartItCrossRefSnapshot>) | null;
  vpnStore?: Pick<VpnSessionQueryStore, 'readSessions'> | null;
  /** 視為本網域(非外部網域)的 NetBIOS 或 DNS 名稱(不分大小寫),預設 ['gsmctw', 'gsmc.com.tw'] */
  managedDomains?: readonly string[];
  /** 單一外部關聯來源逾時毫秒(預設 2000ms,遠低於 Gateway 10s 逾時 D6) */
  sourceTimeoutMs?: number;
  log?: { warn(o: object, m: string): void };
}

export interface EnrichFindingsResult {
  items: NasFinding[];
  dataComplete: boolean;
  incompleteReasons: string[];
  notes: string[];
}

export interface CorrelatableRow {
  account?: string;
  srcIp?: string;
  time?: string;
  eventTime?: number;
  action?: string;
  result?: string;
  correlation?: NasCorrelation;
  dataComplete: boolean;
  incompleteReasons: string[];
}

export interface EnrichRowsResult<T> {
  items: T[];
  dataComplete: boolean;
  incompleteReasons: string[];
}

const DEFAULT_SOURCE_TIMEOUT_MS = 2_000;
const PA_THREAT_LOOKBACK_MS = 24 * 3_600_000;
const SEVERITY_ORDER: Record<NasFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

/** 視為「已成功進入或操作 NAS」的規則(用來判斷 AD 已停用帳號仍登入 NAS → critical) */
const SUCCESS_ACTIVITY_RULES = new Set(['NA-3', 'NA-6', 'NA-8', 'NF-1', 'NF-2', 'NF-6', 'NC-2', 'NC-8']);

function maxSeverity(a: NasFindingSeverity, b: NasFindingSeverity): NasFindingSeverity {
  return SEVERITY_ORDER[b] > SEVERITY_ORDER[a] ? b : a;
}

/** 拆解帳號的網域前綴與 sAMAccountName(大寫) */
export function parseAccountDomain(
  raw: string | null | undefined,
  managedDomains: ReadonlySet<string> = new Set(['gsmctw', 'gsmc.com.tw']),
): { raw: string; domain?: string; sam: string; externalDomain: boolean } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '(unknown)') return { raw: '', sam: '', externalDomain: false };
  const bs = trimmed.indexOf('\\');
  if (bs > 0) {
    const domain = trimmed.slice(0, bs).trim();
    const sam = trimmed.slice(bs + 1).trim();
    const externalDomain = domain.length > 0 && !managedDomains.has(domain.toLowerCase());
    return { raw: trimmed, domain, sam: sam.toUpperCase(), externalDomain };
  }
  const at = trimmed.indexOf('@');
  if (at > 0) {
    const sam = trimmed.slice(0, at).trim();
    const domain = trimmed.slice(at + 1).trim();
    const externalDomain = domain.length > 0 && !managedDomains.has(domain.toLowerCase());
    return { raw: trimmed, domain, sam: sam.toUpperCase(), externalDomain };
  }
  return { raw: trimmed, sam: trimmed.toUpperCase(), externalDomain: false };
}

export function normSam(raw: string | null | undefined): string {
  return parseAccountDomain(raw).sam;
}

/** 對單一非同步關聯查詢套用短逾時(逾時會中止 signal 並拋出 TimeoutError) */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timeout after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      ctrl.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(ctrl.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface AdUserSnap {
  domain: string;
  sam: string;
  displayName?: string;
  department?: string;
  ouPath?: string;
  disabled: boolean;
}

function matchVpnSession(
  sessions: readonly VpnSessionRow[],
  srcIp: string,
  startMs: number,
  endMs: number,
  skewMs: number,
): VpnSessionRow | null {
  if (!srcIp || !sessions.length) return null;
  let best: VpnSessionRow | null = null;
  for (const s of sessions) {
    if (s.privateIp !== srcIp && s.publicIp !== srcIp) continue;
    if (s.loginAt > endMs + skewMs) continue;
    if (s.logoutAt !== null && s.logoutAt < startMs - skewMs) continue;
    if (!best || s.loginAt > best.loginAt) best = s;
  }
  return best;
}

function hasAnyCorrelation(c: NasCorrelation): boolean {
  return Boolean(
    c.account ||
      c.endpoint ||
      c.vpn ||
      c.ad ||
      c.pa ||
      (c.flags && c.flags.length > 0) ||
      (c.notes && c.notes.length > 0),
  );
}

export function createNasCorrelator(deps: NasCorrelatorDeps) {
  const timeoutMs = deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
  const managedSet = new Set((deps.managedDomains ?? ['gsmctw', 'gsmc.com.tw']).map((d) => d.trim().toLowerCase()).filter(Boolean));

  async function loadAdDirectory(
    failed: string[],
    targetSams?: ReadonlySet<string>,
  ): Promise<Map<string, AdUserSnap> | null> {
    if (!deps.adDirectory) return null;
    try {
      const objs = await withTimeout(() => deps.adDirectory!.listAllActiveObjects(), timeoutMs, 'ad-directory');
      const userObjs = objs.filter((o) => {
        if (o.objectClass !== 'user' || !o.sam) return false;
        if (targetSams && !targetSams.has(o.sam.trim().toUpperCase())) return false;
        return true;
      });
      // A3 / P2: 與 AD 網域物件 API 共用同一支 enrichWithNana，即時補值不快取姓名(D50 ①)；NaNa 失敗降級不回 5xx
      let nanaFailed = false;
      const trackedNana: NanaPeopleLookup | null = deps.nanaPeople
        ? {
            async lookup(ids) {
              try {
                return await withTimeout(() => deps.nanaPeople!.lookup(ids), timeoutMs, 'nana');
              } catch (err) {
                nanaFailed = true;
                deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：NaNa 人員補值失敗或逾時，降級為 AD 原值');
                return new Map();
              }
            },
          }
        : null;
      const enrichedObjs = await enrichWithNana(userObjs, trackedNana);
      if (nanaFailed) {
        failed.push('NaNa 人員部門補值失敗或逾時（nana-unavailable），姓名 / 部門已降級為 AD 原值');
      }
      const map = new Map<string, AdUserSnap>();
      for (const o of enrichedObjs) {
        if (o.objectClass !== 'user' || !o.sam) continue;
        const sam = o.sam.trim().toUpperCase();
        const flags = decodeAdFlags(o.flags);
        // 僅保留非敏感姓名/部門/OU/停用旗標，絕不複製 mail / phone / dn（AD 缺姓名且 NaNa 補值失敗時降級為工號/帳號）
        map.set(sam, {
          domain: o.domain,
          sam,
          displayName: o.displayName?.trim() || sam,
          department: o.department?.trim() || undefined,
          ouPath: o.ouPath?.trim() || undefined,
          disabled: flags.disabled,
        });
      }
      return map;
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：AD 目錄查詢失敗或逾時');
      failed.push('AD 目錄查詢失敗或逾時（ad-directory-unavailable）');
      return null;
    }
  }

  async function loadSmartIt(failed: string[]): Promise<Map<string, SmartItCrossRefEndpoint> | null> {
    if (!deps.smartItCrossRef) return null;
    try {
      const snap = await withTimeout(() => deps.smartItCrossRef!(), timeoutMs, 'smartit');
      if (!snap.available) {
        if (snap.reason === 'unavailable') {
          failed.push('SmartIT 端點資料暫時無法使用（smartit-unavailable）');
        }
        return null;
      }
      const byIp = new Map<string, SmartItCrossRefEndpoint>();
      for (const ep of snap.endpoints) {
        const ip = ep.ip?.trim();
        if (ip) byIp.set(ip, ep);
      }
      return byIp;
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：SmartIT 端點查詢失敗或逾時');
      failed.push('SmartIT 端點資料查詢失敗或逾時（smartit-unavailable）');
      return null;
    }
  }

  async function loadVpnSessions(fromMs: number, toMs: number, hasIps: boolean, failed: string[]): Promise<VpnSessionRow[] | null> {
    if (!deps.vpnStore || !hasIps) return null;
    try {
      const fromDay = taipeiDateString(fromMs);
      const toDay = taipeiDateString(toMs);
      return await withTimeout(
        () => deps.vpnStore!.readSessions({ fromDay, toDay, includePrevDay: true, maxRows: 20_000 }),
        timeoutMs,
        'vpn',
      );
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：VPN 連線紀錄查詢失敗或逾時');
      failed.push('VPN 連線資料查詢失敗或逾時（vpn-unavailable）');
      return null;
    }
  }

  function lookupIpNames(ips: readonly string[], failed: string[]): Map<string, ReturnType<NonNullable<NasCorrelatorDeps['ipNames']>['lookup']>> {
    const out = new Map<string, ReturnType<NonNullable<NasCorrelatorDeps['ipNames']>['lookup']>>();
    if (!deps.ipNames || !ips.length) return out;
    try {
      for (const ip of ips) {
        const hit = deps.ipNames.lookup(ip);
        if (hit) out.set(ip, hit);
      }
    } catch (err) {
      deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：IP 對照表查詢失敗');
      failed.push('IP 對照表查詢失敗（ip-names-unavailable）');
    }
    return out;
  }

  async function enrichFindings(
    findings: readonly NasFinding[],
    cfg: NormalizedNasConfig,
    fromMs: number,
    toMs: number,
  ): Promise<EnrichFindingsResult> {
    if (!findings.length) {
      return { items: [], dataComplete: true, incompleteReasons: [], notes: [] };
    }

    const skewMs = cfg.clockSkewSec * 1000;
    const allIps = new Set<string>();
    const allSams = new Set<string>();
    const nf6Ips = new Set<string>();
    const nf12Ips = new Set<string>();
    let minMs = fromMs;
    let maxMs = toMs;
    let nf6Min = Number.POSITIVE_INFINITY;
    let nf6Max = 0;
    let nf12Min = Number.POSITIVE_INFINITY;
    let nf12Max = 0;

    for (const f of findings) {
      const fStart = Date.parse(f.firstAt);
      const fEnd = Date.parse(f.lastAt);
      if (Number.isFinite(fStart) && fStart < minMs) minMs = fStart;
      if (Number.isFinite(fEnd) && fEnd > maxMs) maxMs = fEnd;
      if (f.srcIp) allIps.add(f.srcIp);
      if (f.account) {
        const parsed = parseAccountDomain(f.account, managedSet);
        if (parsed.sam) allSams.add(parsed.sam);
      }
      if (f.rule === 'NF-6' && f.srcIp) {
        nf6Ips.add(f.srcIp);
        if (Number.isFinite(fStart) && fStart < nf6Min) nf6Min = fStart;
        if (Number.isFinite(fEnd) && fEnd > nf6Max) nf6Max = fEnd;
      }
      if ((f.rule === 'NF-1' || f.rule === 'NF-2') && f.srcIp) {
        nf12Ips.add(f.srcIp);
        if (Number.isFinite(fStart) && fStart < nf12Min) nf12Min = fStart;
        if (Number.isFinite(fEnd) && fEnd > nf12Max) nf12Max = fEnd;
      }
    }

    const ipList = [...allIps];
    const samList = [...allSams];
    const failed: string[] = [];
    const ipNameMap = lookupIpNames(ipList, failed);

    const loadAdLockouts = async () => {
      if (!deps.reader?.adLockoutsByAccounts || !samList.length) return null;
      try {
        const rows = await withTimeout(
          (sig) => deps.reader!.adLockoutsByAccounts!(minMs - skewMs, maxMs + skewMs, samList, sig),
          timeoutMs,
          'ad-lockouts',
        );
        return new Map(rows.map((r) => [r.account.toUpperCase(), r]));
      } catch (err) {
        deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：AD 4740 鎖定查詢失敗或逾時');
        failed.push('AD 鎖定事件查詢失敗或逾時（ad-events-unavailable）');
        return null;
      }
    };

    const loadAdFails = async () => {
      // adCorrelationEnabled=false 時不查 AD 4625/4771/4776，也不標 dataComplete=false
      if (!cfg.adCorrelationEnabled || !deps.reader?.adFailSummaryByIpOrAccount || (!ipList.length && !samList.length)) {
        return null;
      }
      try {
        return await withTimeout(
          (sig) => deps.reader!.adFailSummaryByIpOrAccount!(minMs - skewMs, maxMs + skewMs, ipList, samList, sig),
          timeoutMs,
          'ad-fails',
        );
      } catch (err) {
        deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：AD 4625/4771/4776 查詢失敗或逾時');
        failed.push('AD 登入失敗事件查詢失敗或逾時（ad-events-unavailable）');
        return null;
      }
    };

    const loadPaTraffic = async () => {
      // NQ26: 僅對 NF-6(delete/rename/move) 做 PA 流量佐證；NF-5 不收集跳過
      if (!deps.reader?.paTrafficBySrcIps || !nf6Ips.size) return null;
      try {
        const rows = await withTimeout(
          (sig) => deps.reader!.paTrafficBySrcIps!(nf6Min - skewMs, nf6Max + skewMs, [...nf6Ips], sig),
          timeoutMs,
          'pa-traffic',
        );
        return new Map(rows.map((r) => [r.srcIp, r]));
      } catch (err) {
        deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：PA 流量查詢失敗或逾時');
        failed.push('PA 流量查詢失敗或逾時（pa-unavailable）');
        return null;
      }
    };

    const loadPaThreats = async () => {
      if (!deps.reader?.paThreatsBySrcIps || !nf12Ips.size) return null;
      try {
        const rows = await withTimeout(
          (sig) => deps.reader!.paThreatsBySrcIps!(nf12Min - PA_THREAT_LOOKBACK_MS, nf12Max + skewMs, [...nf12Ips], sig),
          timeoutMs,
          'pa-threats',
        );
        return new Map(rows.map((r) => [r.srcIp, r]));
      } catch (err) {
        deps.log?.warn({ err: (err as Error)?.message ?? err }, 'NAS 關聯：PA 威脅查詢失敗或逾時');
        failed.push('PA 威脅查詢失敗或逾時（pa-unavailable）');
        return null;
      }
    };

    const [adDirMap, smartItMap, vpnSessions, adLockoutsMap, adFailsList, paTrafficMap, paThreatsMap] = await Promise.all([
      allSams.size > 0 ? loadAdDirectory(failed, allSams) : Promise.resolve(null),
      loadSmartIt(failed),
      loadVpnSessions(minMs - skewMs, maxMs + skewMs, ipList.length > 0, failed),
      loadAdLockouts(),
      loadAdFails(),
      loadPaTraffic(),
      loadPaThreats(),
    ]);

    const globalFailed = [...new Set(failed)];
    const globalNotes: string[] = [];
    if (!cfg.adCorrelationEnabled) {
      globalNotes.push('AD 對應未啟用');
    }

    const enriched: NasFinding[] = findings.map((orig) => {
      // D50 ①: 複製物件再套用即時關聯，絕不汙染快取中的原始發現
      const item: NasFinding = {
        ...orig,
        evidenceSummary: { ...orig.evidenceSummary },
        incompleteReasons: [...orig.incompleteReasons],
        ...(orig.notes ? { notes: [...orig.notes] } : {}),
      };
      const corr: NasCorrelation = {};
      const flags: string[] = [];
      const corrNotes: string[] = [];

      const parsedAcc = parseAccountDomain(item.account, managedSet);
      const adUser = parsedAcc.sam && !parsedAcc.externalDomain ? adDirMap?.get(parsedAcc.sam) : undefined;
      let disabledLogin = false;

      // 1. 帳號與 AD 目錄（含外部網域標記 NQ15 與已停用帳號仍登入升級 critical）
      if (parsedAcc.externalDomain) {
        corr.account = { domain: parsedAcc.domain, externalDomain: true };
        flags.push('外部網域帳號');
        corrNotes.push(`外部網域帳號（${parsedAcc.domain}，不在 GSMCTW 目錄範圍）`);
      } else if (adUser) {
        disabledLogin = adUser.disabled && SUCCESS_ACTIVITY_RULES.has(item.rule);
        corr.account = {
          domain: parsedAcc.domain ?? adUser.domain,
          externalDomain: false,
          displayName: adUser.displayName,
          department: adUser.department,
          ouPath: adUser.ouPath,
          disabled: adUser.disabled,
          ...(disabledLogin ? { disabledLogin: true } : {}),
        };
        if (disabledLogin) {
          flags.push('AD 已停用帳號仍登入 NAS');
          item.severity = 'critical';
        }
      } else if (parsedAcc.domain) {
        corr.account = { domain: parsedAcc.domain, externalDomain: false };
      }

      // 2. AD 事件（4740 鎖定一律查；4625/4771/4776 依 adCorrelationEnabled 決定）
      const lockoutHit = parsedAcc.sam ? adLockoutsMap?.get(parsedAcc.sam) : undefined;
      const adInfo: NonNullable<NasCorrelation['ad']> = {
        correlationEnabled: cfg.adCorrelationEnabled,
      };
      let hasAdInfo = false;
      if (!cfg.adCorrelationEnabled && (item.rule === 'NA-1' || item.rule === 'NA-2' || item.rule === 'NA-3')) {
        adInfo.note = 'AD 對應未啟用';
        hasAdInfo = true;
      } else if (cfg.adCorrelationEnabled && adFailsList) {
        const matched = adFailsList.filter(
          (r) => (item.srcIp && r.srcIp === item.srcIp) || (parsedAcc.sam && r.account === parsedAcc.sam),
        );
        if (matched.length) {
          adInfo.failCount = matched.reduce((s, x) => s + x.count, 0);
          adInfo.eventIds = [...new Set(matched.map((x) => x.eventId))].sort((a, b) => a - b);
          hasAdInfo = true;
        }
      }
      if (lockoutHit && lockoutHit.count > 0) {
        adInfo.lockoutCount = lockoutHit.count;
        flags.push('AD 帳號曾鎖定 (4740)');
        hasAdInfo = true;
      }
      if (disabledLogin) {
        adInfo.disabledAccountLogin = true;
        hasAdInfo = true;
      }
      if (hasAdInfo) corr.ad = adInfo;

      // 3. IP 對照表 + SmartIT（帳號與電腦使用者比對、NA-8 已知來源增強）
      if (item.srcIp) {
        const ipHit = ipNameMap.get(item.srcIp);
        const epHit = smartItMap?.get(item.srcIp);
        if (ipHit || epHit) {
          const deviceAccount = epHit?.userAccount?.trim() || ipHit?.employeeId?.trim() || undefined;
          const deviceUser = epHit?.userName?.trim() || ipHit?.name?.trim() || undefined;
          const computerName = epHit?.computerName?.trim() || ipHit?.device?.trim() || undefined;
          const department = epHit?.department?.trim() || ipHit?.department?.trim() || undefined;
          const devSam = deviceAccount ? normSam(deviceAccount) : '';
          const userMismatch = Boolean(parsedAcc.sam && devSam && parsedAcc.sam !== devSam);
          corr.endpoint = {
            ipName: ipHit?.name?.trim() || undefined,
            department,
            computerName,
            deviceUser,
            deviceAccount,
            userMismatch,
            knownSource: true,
          };
          if (userMismatch) {
            flags.push('帳號與電腦使用者不符');
          }
          if (item.rule === 'NA-8') {
            corrNotes.push('來源 IP 已登記於內部對照表或 SmartIT');
          }
        }
      }

      // 4. VPN 連線比對（±clockSkewSec）
      const fStart = Date.parse(item.firstAt);
      const fEnd = Date.parse(item.lastAt);
      if (item.srcIp && vpnSessions && Number.isFinite(fStart) && Number.isFinite(fEnd)) {
        const vpnHit = matchVpnSession(vpnSessions, item.srcIp, fStart, fEnd, skewMs);
        if (vpnHit) {
          const vpnAccount = vpnHit.accountRaw || vpnHit.account;
          const vpnSam = normSam(vpnAccount);
          const accountMismatch = Boolean(parsedAcc.sam && vpnSam && parsedAcc.sam !== vpnSam);
          corr.vpn = {
            isVpn: true,
            vpnAccount,
            accountMismatch,
            region: vpnHit.region || undefined,
          };
          if (accountMismatch) {
            flags.push('VPN 帳號與 NAS 帳號不符');
            if (item.rule === 'NA-8') {
              item.severity = maxSeverity(item.severity, 'high');
            } else if (item.rule === 'NA-3') {
              item.severity = 'critical';
            } else {
              item.severity = maxSeverity(item.severity, escalateSeverity(item.severity));
            }
          } else if (item.rule === 'NA-8' && !disabledLogin) {
            item.severity = 'info';
            corrNotes.push('VPN 本人連線（已驗證同帳號）');
          }
        }
      }

      // 5. PA 流量（NF-6 delete/rename/move 專用）與 PA 近期威脅（NF-1 / NF-2）
      const paInfo: NonNullable<NasCorrelation['pa']> = {};
      let hasPaInfo = false;
      if (item.rule === 'NF-6' && item.srcIp && paTrafficMap) {
        const traffic = paTrafficMap.get(item.srcIp);
        if (traffic && (traffic.bytes > 0 || traffic.sessions > 0)) {
          paInfo.trafficStatus = 'observed';
          paInfo.trafficNote = 'PA 觀察到連線流量';
          paInfo.bytes = traffic.bytes;
          paInfo.sessions = traffic.sessions;
        } else {
          paInfo.trafficStatus = 'not-visible';
          paInfo.trafficNote = 'PA 看不到（同網段或未經 PA）';
          paInfo.bytes = 0;
          paInfo.sessions = 0;
        }
        hasPaInfo = true;
      }
      if ((item.rule === 'NF-1' || item.rule === 'NF-2') && item.srcIp && paThreatsMap) {
        const threat = paThreatsMap.get(item.srcIp);
        if (threat && threat.count > 0) {
          paInfo.threatCount = threat.count;
          paInfo.threatNames = threat.threatNames;
          flags.push('來源 IP 近期命中 PA 威脅');
          hasPaInfo = true;
        }
      }
      if (hasPaInfo) corr.pa = paInfo;

      if (flags.length) corr.flags = [...new Set(flags)];
      if (corrNotes.length) corr.notes = [...new Set(corrNotes)];
      if (hasAnyCorrelation(corr)) {
        item.correlation = corr as unknown as Record<string, unknown>;
      }
      if (globalFailed.length) {
        item.dataComplete = false;
        item.incompleteReasons = [...new Set([...item.incompleteReasons, ...globalFailed])];
      }
      return item;
    });

    // 嚴重度可能因關聯而升級/降級，重新依嚴重度 → 最後時間 → key 排序
    enriched.sort(
      (a, b) =>
        SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] ||
        Date.parse(b.lastAt) - Date.parse(a.lastAt) ||
        a.key.localeCompare(b.key),
    );

    return {
      items: enriched,
      dataComplete: globalFailed.length === 0,
      incompleteReasons: globalFailed,
      notes: globalNotes,
    };
  }

  /** 對 events / file-ops / file-activities 分頁列做輕量即時關聯（AD 目錄、IP 對照表、SmartIT、VPN） */
  async function enrichRows<T extends CorrelatableRow>(
    rows: readonly T[],
    cfg: NormalizedNasConfig,
    fromMs: number,
    toMs: number,
  ): Promise<EnrichRowsResult<T>> {
    if (!rows.length) {
      return { items: [], dataComplete: true, incompleteReasons: [] };
    }

    const skewMs = cfg.clockSkewSec * 1000;
    const ipSet = new Set<string>();
    const rowSams = new Set<string>();
    for (const r of rows) {
      if (r.srcIp) ipSet.add(r.srcIp);
      if (r.account) {
        const parsed = parseAccountDomain(r.account, managedSet);
        if (parsed.sam && !parsed.externalDomain) rowSams.add(parsed.sam);
      }
    }
    const ipList = [...ipSet];
    const failed: string[] = [];
    const ipNameMap = lookupIpNames(ipList, failed);

    const [adDirMap, smartItMap, vpnSessions] = await Promise.all([
      rowSams.size > 0 ? loadAdDirectory(failed, rowSams) : Promise.resolve(null),
      loadSmartIt(failed),
      loadVpnSessions(fromMs - skewMs, toMs + skewMs, ipList.length > 0, failed),
    ]);

    const globalFailed = [...new Set(failed)];
    const items = rows.map((orig) => {
      const corr: NasCorrelation = {};
      const flags: string[] = [];
      const corrNotes: string[] = [];

      const parsedAcc = parseAccountDomain(orig.account, managedSet);
      const adUser = parsedAcc.sam && !parsedAcc.externalDomain ? adDirMap?.get(parsedAcc.sam) : undefined;
      const isSuccessRow = orig.result === 'success' || orig.action === 'login_ok' || orig.action === 'share_access' || orig.action === 'delete' || orig.action === 'rename' || orig.action === 'move';

      if (parsedAcc.externalDomain) {
        corr.account = { domain: parsedAcc.domain, externalDomain: true };
        flags.push('外部網域帳號');
      } else if (adUser) {
        const disabledLogin = adUser.disabled && isSuccessRow;
        corr.account = {
          domain: parsedAcc.domain ?? adUser.domain,
          externalDomain: false,
          displayName: adUser.displayName,
          department: adUser.department,
          ouPath: adUser.ouPath,
          disabled: adUser.disabled,
          ...(disabledLogin ? { disabledLogin: true } : {}),
        };
        if (disabledLogin) flags.push('AD 已停用帳號仍登入 NAS');
      }

      if (orig.srcIp) {
        const ipHit = ipNameMap.get(orig.srcIp);
        const epHit = smartItMap?.get(orig.srcIp);
        if (ipHit || epHit) {
          const deviceAccount = epHit?.userAccount?.trim() || ipHit?.employeeId?.trim() || undefined;
          const deviceUser = epHit?.userName?.trim() || ipHit?.name?.trim() || undefined;
          const computerName = epHit?.computerName?.trim() || ipHit?.device?.trim() || undefined;
          const department = epHit?.department?.trim() || ipHit?.department?.trim() || undefined;
          const devSam = deviceAccount ? normSam(deviceAccount) : '';
          const userMismatch = Boolean(parsedAcc.sam && devSam && parsedAcc.sam !== devSam);
          corr.endpoint = {
            ipName: ipHit?.name?.trim() || undefined,
            department,
            computerName,
            deviceUser,
            deviceAccount,
            userMismatch,
            knownSource: true,
          };
          if (userMismatch) flags.push('帳號與電腦使用者不符');
        }

        const tMs = typeof orig.eventTime === 'number' ? orig.eventTime : orig.time ? Date.parse(orig.time) : NaN;
        if (vpnSessions && Number.isFinite(tMs)) {
          const vpnHit = matchVpnSession(vpnSessions, orig.srcIp, tMs, tMs, skewMs);
          if (vpnHit) {
            const vpnAccount = vpnHit.accountRaw || vpnHit.account;
            const vpnSam = normSam(vpnAccount);
            const accountMismatch = Boolean(parsedAcc.sam && vpnSam && parsedAcc.sam !== vpnSam);
            corr.vpn = {
              isVpn: true,
              vpnAccount,
              accountMismatch,
              region: vpnHit.region || undefined,
            };
            if (accountMismatch) flags.push('VPN 帳號與 NAS 帳號不符');
          }
        }
      }

      if (flags.length) corr.flags = [...new Set(flags)];
      if (corrNotes.length) corr.notes = [...new Set(corrNotes)];

      return {
        ...orig,
        ...(hasAnyCorrelation(corr) ? { correlation: corr } : {}),
        dataComplete: orig.dataComplete && globalFailed.length === 0,
        incompleteReasons: globalFailed.length ? [...new Set([...orig.incompleteReasons, ...globalFailed])] : [...orig.incompleteReasons],
      };
    });

    return {
      items,
      dataComplete: globalFailed.length === 0,
      incompleteReasons: globalFailed,
    };
  }

  /** D50 ① 即時解析帳號對應的 AD 目錄 + NaNa 補值姓名 / 部門 / 外部網域（絕不快取；AD 查詢失敗回 available=false） */
  async function resolveAccounts(accounts: readonly string[]): Promise<{
    available: boolean;
    reason?: string;
    incompleteReasons: string[];
    byAccount: Map<
      string,
      { domain?: string; externalDomain: boolean; displayName?: string; department?: string; disabled?: boolean }
    >;
  }> {
    const failed: string[] = [];
    const targetSams = new Set<string>();
    for (const raw of accounts) {
      const parsed = parseAccountDomain(raw, managedSet);
      if (parsed.sam && !parsed.externalDomain) targetSams.add(parsed.sam);
    }
    const adDirMap = await loadAdDirectory(failed, targetSams.size > 0 ? targetSams : undefined);
    const byAccount = new Map<
      string,
      { domain?: string; externalDomain: boolean; displayName?: string; department?: string; disabled?: boolean }
    >();
    // 僅當 AD 目錄本身未設定或失敗時 available=false；NaNa 補值失敗時仍回 AD 原值並以 incompleteReasons 標示
    const available = Boolean(deps.adDirectory && adDirMap !== null);
    const reason = available ? undefined : failed[0] ?? 'AD 目錄未啟用，無法對應部門';

    for (const raw of accounts) {
      const key = raw.trim();
      if (!key || byAccount.has(key)) continue;
      const parsed = parseAccountDomain(key, managedSet);
      if (parsed.externalDomain) {
        byAccount.set(key, { domain: parsed.domain, externalDomain: true });
      } else {
        const hit = parsed.sam ? adDirMap?.get(parsed.sam) : undefined;
        byAccount.set(key, {
          domain: parsed.domain ?? hit?.domain,
          externalDomain: false,
          displayName: hit?.displayName,
          department: hit?.department,
          disabled: hit?.disabled,
        });
      }
    }
    return { available, reason, incompleteReasons: [...new Set(failed)], byAccount };
  }

  /** 即時解析來源 IP 的電腦名稱 / 部門 / 持有者（IP 對照表 + SmartIT，絕不快取） */
  async function resolveEndpoints(ips: readonly string[]): Promise<{
    incompleteReasons: string[];
    byIp: Map<string, { ipName?: string; computerName?: string; department?: string; deviceUser?: string }>;
  }> {
    const failed: string[] = [];
    const uniq = [...new Set(ips.map((x) => x.trim()).filter(Boolean))];
    const ipNameMap = lookupIpNames(uniq, failed);
    const smartItMap = await loadSmartIt(failed);
    const byIp = new Map<string, { ipName?: string; computerName?: string; department?: string; deviceUser?: string }>();
    for (const ip of uniq) {
      const ipHit = ipNameMap.get(ip);
      const epHit = smartItMap?.get(ip);
      if (!ipHit && !epHit) continue;
      byIp.set(ip, {
        ipName: ipHit?.name?.trim() || undefined,
        computerName: epHit?.computerName?.trim() || ipHit?.device?.trim() || undefined,
        department: epHit?.department?.trim() || ipHit?.department?.trim() || undefined,
        deviceUser: epHit?.userName?.trim() || ipHit?.name?.trim() || undefined,
      });
    }
    return { incompleteReasons: [...new Set(failed)], byIp };
  }

  return {
    enrichFindings,
    enrichRows,
    resolveAccounts,
    resolveEndpoints,
    parseAccount: (raw: string | null | undefined) => parseAccountDomain(raw, managedSet),
  };
}

export type NasCorrelator = ReturnType<typeof createNasCorrelator>;
