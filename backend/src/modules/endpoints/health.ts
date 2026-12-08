/**
 * SmartIT 端點健康與專區判斷(P3 網通專區、P4 防毒、P5 硬體 / SSD、P6 Agent 版本與政策;docs/GEMINI-PROMPT-SMARTIT-HEALTH.md):
 *   - 全部為純函式與可設定門檻常數,不依賴 Fastify、store 與資料庫
 *   - 不影響既有 Windows 更新狀態(eol / expiring / behind / ok / unknown)與「需處理未標記」定義
 */

import { isIP } from 'node:net';

export interface EndpointZoneConfig {
  /** 網通 / IT 專區的 NaNa 部門代碼清單(大小寫不敏感,預設空陣列 = 未設定) */
  deptCodes: readonly string[];
  /** 網通 / IT 專區的電腦名稱規則(萬用字元 * 或 /regex/,大小寫不敏感,預設空陣列 = 未設定) */
  namePatterns: readonly string[];
}

export interface EndpointHealthRules {
  /** 系統磁碟剩餘比例低於此值(%)算硬碟快滿(預設 10) */
  diskLowPct: number;
  /** 實體記憶體低於此值(MB)算記憶體不足(預設 4096 = 4 GB) */
  memoryLowMb: number;
  /** SSD 健康度低於此值(0–100)算 SSD 健康度低(預設 80) */
  ssdLowHealth: number;
  /** 公司標準防毒 antivirus_sort 清單(預設 19 / 20 / 22 = 趨勢科技;30 = Windows Defender 預設非標準) */
  antivirusStandardSorts: readonly number[];
  /** P10: 距上次開機達此天數算久未重開機(預設 30) */
  rebootDays?: number;
  /** P10: BIOS 推估機齡達此年數標「汰換評估」(預設 5) */
  machineAgeYears?: number;
}

export const DEFAULT_REBOOT_DAYS = 30;
export const DEFAULT_MACHINE_AGE_YEARS = 5;

export const DEFAULT_ZONE_CONFIG: EndpointZoneConfig = {
  deptCodes: [],
  namePatterns: [],
};

export const DEFAULT_HEALTH_RULES: EndpointHealthRules = {
  diskLowPct: 10,
  memoryLowMb: 4096,
  ssdLowHealth: 80,
  antivirusStandardSorts: [19, 20, 22],
  rebootDays: DEFAULT_REBOOT_DAYS,
  machineAgeYears: DEFAULT_MACHINE_AGE_YEARS,
};

/** Windows Defender 的 SmartIT antivirus_sort 代碼 */
export const DEFENDER_ANTIVIRUS_SORT = 30;
/** SmartIT 未套用政策的預設字串(SCHEMA-POLICY.md §2) */
export const UNASSIGNED_POLICY_NAME = '_policy_unassigned';
/** SmartIT logical_disk 網路磁碟容量上限值(4 TB,SCHEMA-ASSETS.md §7),不可當真實系統磁碟容量 */
export const REMOTE_DISK_CAP_MB = 4_194_303;

export type AntivirusStatus = 'ok' | 'nonstandard' | 'none';

export interface AntivirusProduct {
  name: string;
  version: string | null;
  sort: number | null;
  standard: boolean;
  defender: boolean;
}

export interface AntivirusEval {
  status: AntivirusStatus;
  hasDefender: boolean;
  items: AntivirusProduct[];
}

export interface HardwareHealthEval {
  diskLow: boolean;
  sysDiskFreePct: number | null;
  sysDiskDrive: string | null;
  memoryLow: boolean;
  ssdLow: boolean;
  minSsdHealth: number | null;
}

export interface ParsedAgentVersion {
  nums: number[];
  date: number | null;
}

/** 判斷專區是否已設定(部門代碼或電腦名稱規則至少設一項) */
export function isZoneConfigured(zone: EndpointZoneConfig): boolean {
  return zone.deptCodes.length > 0 || zone.namePatterns.length > 0;
}

/**
 * 驗證並過濾電腦名稱規則:有效規則留用,無效 /regex/ 列入 invalid(供啟動警告,不讓服務啟動失敗)。
 * 規則語法(大小寫不敏感):
 *   - `/regex/` 正規表示式
 *   - 含 `*` 萬用字元(如 `IT-*`、`*IT*`)
 *   - 不含 `*` 且非 `/regex/` 時為「完整比對」(避免 `IT` 誤中 `WAIT-PC`)
 */
export function validateNamePatterns(patterns: readonly string[]): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.startsWith('/') && p.endsWith('/') && p.length >= 2) {
      if (p.length < 3) {
        invalid.push(p);
        continue;
      }
      try {
        new RegExp(p.slice(1, -1), 'i');
        valid.push(p);
      } catch {
        invalid.push(p);
      }
      continue;
    }
    valid.push(p);
  }
  return { valid, invalid };
}

/** 編譯電腦名稱規則:支援 /regex/、含 * 萬用字元,無 * 時為完整比對(大小寫不敏感) */
function matchNamePattern(computerName: string, rawPattern: string): boolean {
  const p = rawPattern.trim();
  if (!p) return false;
  if (p.startsWith('/') && p.endsWith('/') && p.length >= 3) {
    try {
      return new RegExp(p.slice(1, -1), 'i').test(computerName);
    } catch {
      return false;
    }
  }
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(computerName);
}

/**
 * P3 網通 / IT 專區預設部門代碼(需求方 2026-12-08:「S18開頭為資訊/IT部門」)。
 * 結尾 `*` 為前綴比對;NETOPS_ENDPOINT_ZONE_DEPT_CODES 有設定時以設定為準(設 `-` = 關閉部門代碼比對)。
 */
export const DEFAULT_ZONE_DEPT_CODES: readonly string[] = ['S18*'];

/** 部門代碼比對:完整比對,或結尾 `*` 的前綴比對(大小寫不敏感) */
function matchDeptCode(deptCode: string, rule: string): boolean {
  const r = rule.trim().toUpperCase();
  if (!r) return false;
  if (r.endsWith('*')) {
    const prefix = r.slice(0, -1);
    return prefix.length > 0 && deptCode.startsWith(prefix);
  }
  return deptCode === r;
}

/** P3: 判斷電腦是否屬於網通 / IT 專區(未設定一律回 false) */
export function isInZone(deptCode: string | null | undefined, computerName: string | null | undefined, zone: EndpointZoneConfig): boolean {
  if (!isZoneConfigured(zone)) return false;
  const dc = String(deptCode ?? '').trim().toUpperCase();
  if (dc && zone.deptCodes.some((c) => matchDeptCode(dc, c))) return true;
  const name = String(computerName ?? '').trim();
  if (name && zone.namePatterns.some((pat) => matchNamePattern(name, pat))) return true;
  return false;
}

/** P4: 依 SmartIT software(is_antivirus='Y')評估單台電腦防毒狀態(多個防毒有任一標準即算 ok) */
export function evaluateAntivirus(
  rows: readonly { software: string | null; version: string | null; sort: number | null }[],
  standardSorts: readonly number[] = DEFAULT_HEALTH_RULES.antivirusStandardSorts,
): AntivirusEval {
  const standardSet = new Set(standardSorts);
  const seen = new Set<string>();
  const items: AntivirusProduct[] = [];
  for (const r of rows) {
    const name = String(r.software ?? '').trim();
    if (!name) continue;
    const version = r.version?.trim() || null;
    const key = `${name.toLowerCase()}|${version ?? ''}|${r.sort ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const defender = r.sort === DEFENDER_ANTIVIRUS_SORT || /defender/i.test(name);
    const standard = r.sort !== null && standardSet.has(r.sort);
    items.push({ name, version, sort: r.sort, standard, defender });
  }
  if (!items.length) return { status: 'none', hasDefender: false, items: [] };
  const hasStandard = items.some((x) => x.standard);
  const hasDefender = items.some((x) => x.defender);
  return { status: hasStandard ? 'ok' : 'nonstandard', hasDefender, items };
}

/** P5: 評估單台電腦硬體健康(系統磁碟剩餘 %、記憶體 MB、多顆 SSD 取最低健康度) */
export function evaluateHardwareHealth(
  computer: { memoryMb: number | null; diskMb: number | null; diskFreeMb: number | null },
  sysDisks: readonly { drive: string; type: string | null; totalMb: number | null; freeMb: number | null }[],
  physicalDisks: readonly { isSsd: string | null; ssdHealth: number | null }[],
  rules: Pick<EndpointHealthRules, 'diskLowPct' | 'memoryLowMb' | 'ssdLowHealth'> = DEFAULT_HEALTH_RULES,
): HardwareHealthEval {
  // 系統磁碟:排除 Remote 或 4194303 MB 網路磁碟上限值(SCHEMA-ASSETS.md §7),多顆系統碟取剩餘比例最低者
  const validSys = sysDisks.filter(
    (d) =>
      d.totalMb !== null &&
      d.totalMb > 0 &&
      d.totalMb < REMOTE_DISK_CAP_MB &&
      d.freeMb !== null &&
      d.freeMb >= 0 &&
      String(d.type ?? '').toLowerCase() !== 'remote',
  );
  let sysDiskFreePct: number | null = null;
  let sysDiskDrive: string | null = null;
  if (validSys.length > 0) {
    for (const d of validSys) {
      const pct = Math.round(((d.freeMb! / d.totalMb!) * 1000)) / 10;
      if (sysDiskFreePct === null || pct < sysDiskFreePct) {
        sysDiskFreePct = pct;
        sysDiskDrive = d.drive || null;
      }
    }
  } else if (sysDisks.length === 0 && computer.diskMb !== null && computer.diskMb > 0 && computer.diskMb < REMOTE_DISK_CAP_MB && computer.diskFreeMb !== null && computer.diskFreeMb >= 0) {
    // 只在沒有任何 logical_disk 系統碟列時才退回 smartit.hdd / hdd_free(若系統碟列存在但全為異常/Remote,不誤用全實體碟總和)
    sysDiskFreePct = Math.round(((computer.diskFreeMb / computer.diskMb) * 1000)) / 10;
  }

  const diskLow = sysDiskFreePct !== null && sysDiskFreePct < rules.diskLowPct;
  const memoryLow = computer.memoryMb !== null && computer.memoryMb > 0 && computer.memoryMb < rules.memoryLowMb;

  // 多顆 SSD 取最低 ssdhealth(有效範圍 0–100;只採計明確標示 isSsd = 'Y',避免非 SSD 的 ssdhealth=0 誤判)
  let minSsdHealth: number | null = null;
  for (const p of physicalDisks) {
    if (String(p.isSsd ?? '').trim().toUpperCase() !== 'Y') continue;
    if (p.ssdHealth === null || !Number.isFinite(p.ssdHealth) || p.ssdHealth < 0 || p.ssdHealth > 100) continue;
    if (minSsdHealth === null || p.ssdHealth < minSsdHealth) minSsdHealth = p.ssdHealth;
  }
  const ssdLow = minSsdHealth !== null && minSsdHealth < rules.ssdLowHealth;

  return { diskLow, sysDiskFreePct, sysDiskDrive, memoryLow, ssdLow, minSsdHealth };
}

/**
 * P6: 解析 SmartIT Agent 版本字串(例 `10.1(10.1.26.0508_20260720)`、`10.1(10.1.24.1016)`、`10.1.26.0508`)。
 * 無法解析回 null(視為「無法判斷」,不當成舊版)。
 */
export function parseAgentVersion(raw: string | null | undefined): ParsedAgentVersion | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // 優先取括號內的完整組建版號與日期(如 10.1.26.0508_20260720)
  const inner = /\(\s*(\d+(?:\.\d+)+)(?:_(\d{8}))?\s*\)/.exec(s);
  const direct = !inner ? /^v?(\d+(?:\.\d+)+)(?:_(\d{8}))?$/.exec(s) : null;
  const m = inner ?? direct;
  if (!m) return null;
  const nums = m[1]!.split('.').map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  const date = m[2] ? Number(m[2]) : null;
  return { nums, date: date !== null && Number.isInteger(date) ? date : null };
}

/** 比較兩個已解析的 Agent 版本:<0 表示 a 較舊、0 相同、>0 表示 a 較新 */
export function compareAgentVersion(a: ParsedAgentVersion, b: ParsedAgentVersion): number {
  const len = Math.max(a.nums.length, b.nums.length);
  for (let i = 0; i < len; i++) {
    const diff = (a.nums[i] ?? 0) - (b.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (a.date !== null && b.date !== null && a.date !== b.date) return a.date - b.date;
  return 0;
}

/** 從多台有效電腦找出公司內最新可解析的 Agent 版本字串 */
export function findLatestAgentVersion(versions: readonly (string | null | undefined)[]): { version: string; parsed: ParsedAgentVersion } | null {
  let best: { version: string; parsed: ParsedAgentVersion } | null = null;
  for (const raw of versions) {
    const parsed = parseAgentVersion(raw);
    if (!parsed) continue;
    const version = String(raw).trim();
    if (!best || compareAgentVersion(parsed, best.parsed) > 0) best = { version, parsed };
  }
  return best;
}

/**
 * P6: 判斷電腦是否「沒套政策」:
 *   - client_policy_name 為空或 `_policy_unassigned`(SCHEMA-POLICY.md §2)
 *   - 或 policy_apply_switch 明確為 'N'
 */
export function isPolicyUnassigned(policyName: string | null | undefined, policyApplySwitch?: string | null): boolean {
  const name = String(policyName ?? '').trim();
  if (!name || name === UNASSIGNED_POLICY_NAME) return true;
  if (String(policyApplySwitch ?? '').trim().toUpperCase() === 'N') return true;
  return false;
}

export interface LifecycleEval {
  /** 距上次開機天數(Agent 逾時未回報或無法解析時為 null = 無法判斷) */
  uptimeDays: number | null;
  /** 是否久未重開機(≥ rebootDays;Agent 逾時一律 false) */
  longUptime: boolean;
  /** 解析後的 BIOS 日期(YYYY-MM-DD;無法解析或 <2000 或 >today 回 null) */
  biosDate: string | null;
  /** 以 BIOS 日期推估的機齡(年,小數點 1 位;null = 無法判斷) */
  machineAgeYears: number | null;
  /** 是否達汰換評估門檻(≥ machineAgeYears) */
  replaceAge: boolean;
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  return Math.floor((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86_400_000);
}

/**
 * P10: 解析 SmartIT bios_date(標準格式 MM/dd/yyyy,亦容錯 M/d/yyyy 或 yyyy-MM-dd)。
 * 明顯不合理(早於 2000 年、晚於今天或不存在的日期)一律回 null(無法判斷)。
 */
export function parseBiosDate(raw: string | null | undefined, todayYmd: string): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let y = 0;
  let m = 0;
  let d = 0;
  const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  const ymd = !mdy ? /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s) : null;
  if (mdy) {
    m = Number(mdy[1]);
    d = Number(mdy[2]);
    y = Number(mdy[3]);
  } else if (ymd) {
    y = Number(ymd[1]);
    m = Number(ymd[2]);
    d = Number(ymd[3]);
  } else {
    return null;
  }
  if (y < 2000 || !isValidCalendarDate(y, m, d)) return null;
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (iso > todayYmd) return null;
  return iso;
}

/**
 * P10: 解析 systemlastboottime(17 碼 yyyyMMddHHmmssfff 或 14 碼 yyyyMMddHHmmss 本地時間)為 YYYY-MM-DD。
 * 未來日期或無效日期回 null。
 */
export function parseLastBootDay(raw: string | null | undefined, todayYmd: string): string | null {
  const s = String(raw ?? '').trim();
  if (!/^\d{14}(\d{3})?$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const hh = Number(s.slice(8, 10));
  const mm = Number(s.slice(10, 12));
  const ss = Number(s.slice(12, 14));
  if (y < 2000 || !isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (iso > todayYmd) return null;
  return iso;
}

/** P10: 評估單台電腦久未重開機與機齡(Agent 逾時未回報時開機天數為 null,不算久未重開機) */
export function evaluateLifecycle(
  input: { lastBoot: string | null | undefined; agentStale: boolean; biosDate: string | null | undefined },
  todayYmd: string,
  rules: Pick<EndpointHealthRules, 'rebootDays' | 'machineAgeYears'> = DEFAULT_HEALTH_RULES,
): LifecycleEval {
  const rebootDays = rules.rebootDays ?? DEFAULT_REBOOT_DAYS;
  const ageYearsThreshold = rules.machineAgeYears ?? DEFAULT_MACHINE_AGE_YEARS;

  let uptimeDays: number | null = null;
  if (!input.agentStale) {
    const bootDay = parseLastBootDay(input.lastBoot, todayYmd);
    if (bootDay) {
      const diff = diffDaysYmd(bootDay, todayYmd);
      if (diff >= 0) uptimeDays = diff;
    }
  }
  const longUptime = uptimeDays !== null && uptimeDays >= rebootDays;

  const biosDate = parseBiosDate(input.biosDate, todayYmd);
  let rawAgeYears: number | null = null;
  let machineAgeYears: number | null = null;
  if (biosDate) {
    const days = diffDaysYmd(biosDate, todayYmd);
    if (days >= 0) {
      rawAgeYears = days / 365.25;
      machineAgeYears = Math.round(rawAgeYears * 10) / 10;
    }
  }
  const replaceAge = rawAgeYears !== null && rawAgeYears >= ageYearsThreshold;

  return { uptimeDays, longUptime, biosDate, machineAgeYears, replaceAge };
}

export type PaTrafficFlagStatus = 'none' | 'hit' | 'ip-reassigned' | 'unknown';

export interface PaTrafficCrossEval {
  /** hit = Agent 逾時且 PA 近 24h 有流量(需確認); ip-reassigned = 同 IP 已在正常電腦上(DHCP 改配); unknown = PA 查詢失敗或未啟用 */
  status: PaTrafficFlagStatus;
  sessions: number;
  bytes: number;
  lastSeenAt: string | null;
}

export interface PaSrcActivity {
  ip: string;
  sessions: number;
  bytes: number;
  lastSeenMs: number;
}

/** P11 單次向 ClickHouse 批次查詢的來源 IP 上限;超過此上限截斷的 IP 標為 unknown(不判為沒流量) */
export const MAX_PA_TRAFFIC_IPS = 2000;

/** 驗證是否為合法 IPv4 / IPv6 位址(排除含 % zone id 的 IPv6) */
export function isValidPaIp(raw: string | null | undefined): boolean {
  const s = String(raw ?? '').trim();
  return Boolean(s) && !s.includes('%') && isIP(s) !== 0;
}

/**
 * P11: 判斷 Agent 逾時未回報的電腦在 PA 近 24 小時是否仍有流量(含 DHCP IP 改配防誤判):
 *   - 若同一 IP 已出現在另一台 Agent 正常(未逾時)的電腦,標記 ip-reassigned,不算命中
 *   - 若 ClickHouse 查詢失敗或未啟用(paAvailable=false),逾時電腦標記 unknown(無法判斷),不回 5xx
 *   - M4: 電腦有填 IP 但格式無效、或因超過 2000 上限被截斷未送查(不在 queriedIps 內)時,標記 unknown(不得誤判為沒流量)
 */
export function evaluateOfflinePaTraffic(
  computers: readonly { id: string; ip: string | null; agentStale: boolean }[],
  activityByIp: ReadonlyMap<string, PaSrcActivity>,
  paAvailable: boolean,
  queriedIps?: ReadonlySet<string>,
): Map<string, PaTrafficCrossEval> {
  const activeIps = new Set<string>();
  for (const c of computers) {
    const ip = String(c.ip ?? '').trim();
    if (!c.agentStale && ip) activeIps.add(ip);
  }
  const result = new Map<string, PaTrafficCrossEval>();
  for (const c of computers) {
    const ip = String(c.ip ?? '').trim();
    if (!c.agentStale || !ip) {
      result.set(c.id, { status: 'none', sessions: 0, bytes: 0, lastSeenAt: null });
      continue;
    }
    if (!paAvailable || !isValidPaIp(ip) || (queriedIps && !queriedIps.has(ip))) {
      result.set(c.id, { status: 'unknown', sessions: 0, bytes: 0, lastSeenAt: null });
      continue;
    }
    const act = activityByIp.get(ip);
    if (!act || act.sessions <= 0) {
      result.set(c.id, { status: 'none', sessions: 0, bytes: 0, lastSeenAt: null });
      continue;
    }
    const lastSeenAt = act.lastSeenMs > 0 ? new Date(act.lastSeenMs).toISOString() : null;
    if (activeIps.has(ip)) {
      result.set(c.id, { status: 'ip-reassigned', sessions: act.sessions, bytes: act.bytes, lastSeenAt });
    } else {
      result.set(c.id, { status: 'hit', sessions: act.sessions, bytes: act.bytes, lastSeenAt });
    }
  }
  return result;
}
