/**
 * 群暉 NAS 監控設定核心與驗證(NS-8;docs/NAS-SYSLOG-PLAN.md §4.4、§5、NQ5、NQ7、NQ12、NQ14)。
 * 不依賴 Fastify。沿用 infra/store/nas.ts 的 nas/config.json 與歷史備份(不另開第二份檔案、不建 SQL Server 表)。
 *
 * 設計重點:
 *   - 五類清單(敏感共用資料夾、管理員帳號、服務帳號、IT 管理 IP / CIDR、允許套件、預期 Hyper Backup 工作)皆預設空陣列,不內建真實名單。
 *   - 空白清單時於 listStatus 明確標示 status: 'unset' / label: '未設定',供 API 回應與畫面顯示降級原因。
 *   - 寫入比對 version 樂觀鎖,不一致回 409 NETOPS_NAS_SETTINGS_VERSION_CONFLICT(附 details.currentVersion)。
 */
import { AppError } from '../../errors.js';
import type { NasConfigFile, NasConfigHistoryItem, NasOffHoursConfig, NasStore } from '../../infra/store/nas.js';
import { normalizeNasAccount } from '../../ingest/nas-rows.js';

export interface NasConfigError {
  field: string;
  message: string;
}

export type NasListKey =
  | 'sensitiveShares'
  | 'adminAccounts'
  | 'serviceAccounts'
  | 'itAdminIps'
  | 'allowedPackages'
  | 'expectedBackupJobs';

export interface NasListStatusItem {
  key: NasListKey;
  configured: boolean;
  count: number;
  status: 'configured' | 'unset';
  label: '已設定' | '未設定';
  affectedRules: readonly string[];
  degradedBehavior: string;
}

export type NasListStatusMap = Record<NasListKey, NasListStatusItem>;

export interface NormalizedNasConfig {
  sensitiveShares: string[];
  adminAccounts: string[];
  serviceAccounts: string[];
  itAdminIps: string[];
  allowedPackages: string[];
  expectedBackupJobs: string[];
  offHours: Required<NasOffHoursConfig>;
  thresholds: Record<string, number>;
  ransomNotePatterns: string[];
  dangerousExtensions: string[];
  hashLeakExtensions: string[];
  countOnlyExtensions: string[];
  dangerousAllowShares: string[];
  codeFileExtensions: string[];
  packageDirMarkers: string[];
  codeBurstEnabled: boolean;
  maintenanceUntil: string | null;
  clockSkewSec: number;
  adCorrelationEnabled: boolean;
  fileLogSilentEnabled: boolean;
}

export type NasSettingsSource = 'file' | 'default' | 'invalid';

export interface NasSettingsView {
  version: number;
  source: NasSettingsSource;
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  config: NormalizedNasConfig;
  listStatus: NasListStatusMap;
  history: NasConfigHistoryItem[];
  errors?: NasConfigError[];
}

/** 規劃書 §5 建議門檻預設值(NQ7:正式區觀察 2 週後再調) */
export const NAS_DEFAULT_THRESHOLDS: Readonly<Record<string, number>> = {
  'NA-1': 10,
  'NA-2': 5,
  'NA-3': 5,
  'NF-1': 200,
  'NF-2': 500,
  'NF-3': 1000,
  'NF-3_DIRS': 20,
  'NF-4': 3,
  'NF-5': 500,
  'NF-6': 300,
  'NF-7': 30,
  'NF-8': 20,
  'NF-8_SHARES': 3,
  'NF-8_LNK': 20,
  'NF-9': 500,
  'NF-9_HIGH': 5000,
  'NF-9_SHARES': 3,
  'NB-4': 26,
  'NB-7': 15,
};

export const NAS_THRESHOLD_KEYS = Object.keys(NAS_DEFAULT_THRESHOLDS);

export const NAS_DEFAULT_RANSOM_PATTERNS: readonly string[] = [
  '*README*.txt',
  '*DECRYPT*',
  '*RECOVER*',
  '*RESTORE*',
  'HOW_TO_*',
];

export const NAS_DEFAULT_DANGEROUS_EXTENSIONS: readonly string[] = [
  'exe', 'dll', 'scr', 'com', 'pif', 'bat', 'cmd', 'ps1', 'psm1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'msi', 'msp',
  'jar', 'reg', 'iso', 'img', 'cpl', 'msc', 'msix', 'appx',
  'appxbundle', 'application', 'gadget', 'sys', 'drv', 'ocx', 'inf',
  'chm', 'wsc', 'sct', 'ws', 'vb', 'vhd', 'vhdx', 'xll', 'xlam',
];

export const NAS_DEFAULT_HASH_LEAK_EXTENSIONS: readonly string[] = [
  'scf',
  'library-ms',
  'searchconnector-ms',
  'url',
];

export const NAS_DEFAULT_COUNT_ONLY_EXTENSIONS: readonly string[] = ['lnk'];

export const NAS_DEFAULT_CODE_FILE_EXTENSIONS: readonly string[] = [
  'js', 'mjs', 'cjs', 'ts', 'py', 'pyc', 'pyd', 'whl', 'jar', 'class', 'so', 'node',
];

export const NAS_DEFAULT_PACKAGE_DIR_MARKERS: readonly string[] = [
  'node_modules/',
  'site-packages/',
  '__pycache__/',
  '.venv/',
  'venv/',
];

export const NAS_DEFAULT_OFF_HOURS: Required<NasOffHoursConfig> = {
  startHour: 20,
  endHour: 7,
  holidays: [],
};

export const DEFAULT_CLOCK_SKEW_SEC = 120;
export const DEFAULT_AD_CORRELATION_ENABLED = false;
export const DEFAULT_FILE_LOG_SILENT_ENABLED = false;
export const DEFAULT_CODE_BURST_ENABLED = true;

export function defaultNasConfig(): NormalizedNasConfig {
  return {
    sensitiveShares: [],
    adminAccounts: [],
    serviceAccounts: [],
    itAdminIps: [],
    allowedPackages: [],
    expectedBackupJobs: [],
    offHours: { startHour: NAS_DEFAULT_OFF_HOURS.startHour, endHour: NAS_DEFAULT_OFF_HOURS.endHour, holidays: [] },
    thresholds: { ...NAS_DEFAULT_THRESHOLDS },
    ransomNotePatterns: [...NAS_DEFAULT_RANSOM_PATTERNS],
    dangerousExtensions: [...NAS_DEFAULT_DANGEROUS_EXTENSIONS],
    hashLeakExtensions: [...NAS_DEFAULT_HASH_LEAK_EXTENSIONS],
    countOnlyExtensions: [...NAS_DEFAULT_COUNT_ONLY_EXTENSIONS],
    dangerousAllowShares: [],
    codeFileExtensions: [...NAS_DEFAULT_CODE_FILE_EXTENSIONS],
    packageDirMarkers: [...NAS_DEFAULT_PACKAGE_DIR_MARKERS],
    codeBurstEnabled: DEFAULT_CODE_BURST_ENABLED,
    maintenanceUntil: null,
    clockSkewSec: DEFAULT_CLOCK_SKEW_SEC,
    adCorrelationEnabled: DEFAULT_AD_CORRELATION_ENABLED,
    fileLogSilentEnabled: DEFAULT_FILE_LOG_SILENT_ENABLED,
  };
}

const CTRL_RE = /[\u0000-\u001f\u007f]/;
const EXT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHARE_NAME_RE = /^[^\\/:*?"<>|\u0000-\u001f]{1,128}$/;
const ACCOUNT_RE = /^(?:[A-Za-z0-9._-]{1,64}\\[A-Za-z0-9._$-]{1,64}|[A-Za-z0-9._$-]{1,64})$/;
const IPV4_OR_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** 驗證 IPv4 或 IPv4/CIDR 並回傳解析後的 32-bit 網路與遮罩;不合法回 null */
export function parseIpv4Cidr(input: string): { ip: number; mask: number; prefix: number; normalized: string } | null {
  const s = input.trim();
  const m = IPV4_OR_CIDR_RE.exec(s);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  const prefix = m[5] !== undefined ? Number(m[5]) : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const ip = (((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0);
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const normalized = m[5] !== undefined ? `${octets.join('.')}/${prefix}` : octets.join('.');
  return { ip: (ip & mask) >>> 0, mask, prefix, normalized };
}

/** 檢查單一 IPv4 是否命中任一 IPv4 / CIDR 清單項目 */
export function ipMatchesCidrList(ipStr: string, cidrs: readonly string[]): boolean {
  const ipParsed = parseIpv4Cidr(ipStr);
  if (!ipParsed || ipParsed.prefix !== 32) return false;
  for (const c of cidrs) {
    const net = parseIpv4Cidr(c);
    if (!net) continue;
    if (((ipParsed.ip & net.mask) >>> 0) === net.ip) return true;
  }
  return false;
}

/** 判斷單一 IPv4 是否屬 RFC 1918 / loopback / link-local 內網 */
export function isPrivateOrInternalIpv4(ipStr: string): boolean {
  const parsed = parseIpv4Cidr(ipStr);
  if (!parsed || parsed.prefix !== 32) return false;
  const a = (parsed.ip >>> 24) & 0xff;
  const b = (parsed.ip >>> 16) & 0xff;
  if (a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isValidDay(s: string): boolean {
  const m = DAY_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * 驗證並正規化 NAS 設定內容(純函式);收集全部欄位錯誤供畫面一次顯示。
 */
export function validateNasConfig(raw: unknown): { config: NormalizedNasConfig | null; errors: NasConfigError[] } {
  const errors: NasConfigError[] = [];
  const err = (field: string, message: string) => errors.push({ field, message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: null, errors: [{ field: '', message: '設定內容必須是 JSON 物件' }] };
  }
  const o = raw as Record<string, unknown>;
  const out = defaultNasConfig();

  // 1. sensitiveShares
  if (o.sensitiveShares !== undefined) {
    if (!Array.isArray(o.sensitiveShares)) err('sensitiveShares', '必須是陣列');
    else if (o.sensitiveShares.length > 200) err('sensitiveShares', '最多 200 個敏感共用資料夾');
    else {
      const seen = new Set<string>();
      const list: string[] = [];
      o.sensitiveShares.forEach((v, i) => {
        if (typeof v !== 'string') return err(`sensitiveShares[${i}]`, '必須是字串');
        const trimmed = v.trim().replace(/^\/+|\/+$/g, '');
        if (!trimmed || trimmed === '.' || trimmed === '..' || !SHARE_NAME_RE.test(trimmed)) {
          return err(`sensitiveShares[${i}]`, '共用資料夾名稱格式不正確(不可含 / \\ : * ? " < > | 或控制字元)');
        }
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(trimmed);
        }
      });
      out.sensitiveShares = list;
    }
  }

  // 2. adminAccounts & serviceAccounts
  for (const field of ['adminAccounts', 'serviceAccounts'] as const) {
    const val = o[field];
    if (val === undefined) continue;
    if (!Array.isArray(val)) {
      err(field, '必須是陣列');
      continue;
    }
    if (val.length > 500) {
      err(field, '最多 500 個帳號');
      continue;
    }
    const seen = new Set<string>();
    const list: string[] = [];
    val.forEach((v, i) => {
      if (typeof v !== 'string') return err(`${field}[${i}]`, '必須是字串');
      const trimmed = v.trim();
      if (!trimmed || !ACCOUNT_RE.test(trimmed)) {
        return err(`${field}[${i}]`, '帳號格式須為 DOMAIN\\user 或本機帳號名稱(限英數與 . _ - $)');
      }
      const norm = normalizeNasAccount(trimmed).account;
      const key = norm.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(norm);
      }
    });
    out[field] = list;
  }

  // 3. itAdminIps
  if (o.itAdminIps !== undefined) {
    if (!Array.isArray(o.itAdminIps)) err('itAdminIps', '必須是陣列');
    else if (o.itAdminIps.length > 500) err('itAdminIps', '最多 500 筆 IP / CIDR');
    else {
      const seen = new Set<string>();
      const list: string[] = [];
      o.itAdminIps.forEach((v, i) => {
        if (typeof v !== 'string') return err(`itAdminIps[${i}]`, '必須是字串');
        const parsed = parseIpv4Cidr(v);
        if (!parsed) return err(`itAdminIps[${i}]`, '必須是合法 IPv4 或 IPv4/CIDR(例如 192.0.2.10 或 192.0.2.0/24)');
        if (!seen.has(parsed.normalized)) {
          seen.add(parsed.normalized);
          list.push(parsed.normalized);
        }
      });
      out.itAdminIps = list;
    }
  }

  // 4. allowedPackages & expectedBackupJobs
  for (const [field, label] of [
    ['allowedPackages', '套件名稱'],
    ['expectedBackupJobs', 'Hyper Backup 工作名稱'],
  ] as const) {
    const val = o[field];
    if (val === undefined) continue;
    if (!Array.isArray(val)) {
      err(field, '必須是陣列');
      continue;
    }
    if (val.length > 200) {
      err(field, `最多 200 筆${label}`);
      continue;
    }
    const seen = new Set<string>();
    const list: string[] = [];
    val.forEach((v, i) => {
      if (typeof v !== 'string') return err(`${field}[${i}]`, '必須是字串');
      const trimmed = v.trim();
      if (!trimmed || trimmed.length > 128 || CTRL_RE.test(trimmed)) {
        return err(`${field}[${i}]`, `${label}必須為 1–128 字且不可含控制字元`);
      }
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(trimmed);
      }
    });
    out[field] = list;
  }

  // 5. offHours
  if (o.offHours !== undefined) {
    if (!o.offHours || typeof o.offHours !== 'object' || Array.isArray(o.offHours)) {
      err('offHours', '必須是物件');
    } else {
      const oh = o.offHours as Record<string, unknown>;
      if (oh.startHour !== undefined) {
        if (typeof oh.startHour !== 'number' || !Number.isInteger(oh.startHour) || oh.startHour < 0 || oh.startHour > 23) {
          err('offHours.startHour', '必須為 0–23 的整數');
        } else out.offHours.startHour = oh.startHour;
      }
      if (oh.endHour !== undefined) {
        if (typeof oh.endHour !== 'number' || !Number.isInteger(oh.endHour) || oh.endHour < 0 || oh.endHour > 23) {
          err('offHours.endHour', '必須為 0–23 的整數');
        } else out.offHours.endHour = oh.endHour;
      }
      if (oh.holidays !== undefined) {
        if (!Array.isArray(oh.holidays)) err('offHours.holidays', '必須是陣列');
        else if (oh.holidays.length > 366) err('offHours.holidays', '最多 366 天');
        else {
          const seen = new Set<string>();
          const days: string[] = [];
          oh.holidays.forEach((v, i) => {
            if (typeof v !== 'string' || !isValidDay(v.trim())) return err(`offHours.holidays[${i}]`, '必須為合法日期 YYYY-MM-DD');
            const d = v.trim();
            if (!seen.has(d)) {
              seen.add(d);
              days.push(d);
            }
          });
          out.offHours.holidays = days.sort();
        }
      }
    }
  }

  // 6. thresholds
  if (o.thresholds !== undefined) {
    if (!o.thresholds || typeof o.thresholds !== 'object' || Array.isArray(o.thresholds)) {
      err('thresholds', '必須是物件');
    } else {
      const th = o.thresholds as Record<string, unknown>;
      for (const [k, v] of Object.entries(th)) {
        if (!Object.prototype.hasOwnProperty.call(NAS_DEFAULT_THRESHOLDS, k)) {
          err(`thresholds.${k}`, `不支援的規則門檻代碼:${k}`);
          continue;
        }
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000) {
          err(`thresholds.${k}`, '門檻必須為 1–1,000,000 的整數');
          continue;
        }
        out.thresholds[k] = v;
      }
    }
  }

  // 7. ransomNotePatterns（最多 200 筆，不分大小寫去重）
  if (o.ransomNotePatterns !== undefined) {
    if (!Array.isArray(o.ransomNotePatterns)) err('ransomNotePatterns', '必須是陣列');
    else if (o.ransomNotePatterns.length > 200) err('ransomNotePatterns', '最多 200 筆樣式');
    else {
      const seen = new Set<string>();
      const list: string[] = [];
      o.ransomNotePatterns.forEach((v, i) => {
        if (typeof v !== 'string') return err(`ransomNotePatterns[${i}]`, '必須是字串');
        const trimmed = v.trim();
        if (!trimmed || trimmed.length > 100 || CTRL_RE.test(trimmed)) {
          return err(`ransomNotePatterns[${i}]`, '樣式必須為 1–100 字且不可含控制字元');
        }
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(trimmed);
        }
      });
      out.ransomNotePatterns = list;
    }
  }

  // 7b. 副檔名清單：轉小寫、去掉前導點、去重，每個清單最多 200 個
  for (const [field, label] of [
    ['dangerousExtensions', '危險類型副檔名'],
    ['hashLeakExtensions', '雜湊外洩副檔名'],
    ['countOnlyExtensions', '計數型副檔名'],
    ['codeFileExtensions', '程式 / 套件副檔名'],
  ] as const) {
    const val = o[field];
    if (val === undefined) continue;
    if (!Array.isArray(val)) {
      err(field, '必須是陣列');
      continue;
    }
    if (val.length > 200) {
      err(field, `最多 200 個${label}`);
      continue;
    }
    const seen = new Set<string>();
    const list: string[] = [];
    val.forEach((v, i) => {
      if (typeof v !== 'string') return err(`${field}[${i}]`, '必須是字串');
      const norm = v.trim().replace(/^\.+/, '').toLowerCase();
      if (!norm || !EXT_RE.test(norm)) {
        return err(`${field}[${i}]`, `${label}格式不正確（僅限英數、-、_，最多 32 字）`);
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        list.push(norm);
      }
    });
    out[field] = list;
  }

  // 7c. dangerousAllowShares（共用資料夾白名單，最多 200 個）
  if (o.dangerousAllowShares !== undefined) {
    if (!Array.isArray(o.dangerousAllowShares)) err('dangerousAllowShares', '必須是陣列');
    else if (o.dangerousAllowShares.length > 200) err('dangerousAllowShares', '最多 200 個豁免共用資料夾');
    else {
      const seen = new Set<string>();
      const list: string[] = [];
      o.dangerousAllowShares.forEach((v, i) => {
        if (typeof v !== 'string') return err(`dangerousAllowShares[${i}]`, '必須是字串');
        const trimmed = v.trim().replace(/^\/+|\/+$/g, '');
        if (!trimmed || trimmed === '.' || trimmed === '..' || !SHARE_NAME_RE.test(trimmed)) {
          return err(`dangerousAllowShares[${i}]`, '共用資料夾名稱格式不正確(不可含 / \\ : * ? " < > | 或控制字元)');
        }
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(trimmed);
        }
      });
      out.dangerousAllowShares = list;
    }
  }

  // 7d. packageDirMarkers（套件目錄標記，統一小寫斜線結尾並去重，最多 200 個）
  if (o.packageDirMarkers !== undefined) {
    if (!Array.isArray(o.packageDirMarkers)) err('packageDirMarkers', '必須是陣列');
    else if (o.packageDirMarkers.length > 200) err('packageDirMarkers', '最多 200 個套件目錄標記');
    else {
      const seen = new Set<string>();
      const list: string[] = [];
      o.packageDirMarkers.forEach((v, i) => {
        if (typeof v !== 'string') return err(`packageDirMarkers[${i}]`, '必須是字串');
        const cleaned = v.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
        if (!cleaned || cleaned.length > 128 || CTRL_RE.test(cleaned) || cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
          return err(`packageDirMarkers[${i}]`, '套件目錄標記格式不正確（不可含 .. 或控制字元）');
        }
        const norm = `${cleaned}/`;
        if (!seen.has(norm)) {
          seen.add(norm);
          list.push(norm);
        }
      });
      out.packageDirMarkers = list;
    }
  }

  // 7e. codeBurstEnabled（NF-9 開關，預設 true）
  if (o.codeBurstEnabled !== undefined) {
    if (typeof o.codeBurstEnabled !== 'boolean') {
      err('codeBurstEnabled', 'NF-9 大量程式 / 套件檔提示開關必須為布林值');
    } else {
      out.codeBurstEnabled = o.codeBurstEnabled;
    }
  }

  // 8. maintenanceUntil
  if (o.maintenanceUntil !== undefined && o.maintenanceUntil !== null && o.maintenanceUntil !== '') {
    if (typeof o.maintenanceUntil !== 'string' || !ISO_TZ_RE.test(o.maintenanceUntil.trim()) || Number.isNaN(Date.parse(o.maintenanceUntil.trim()))) {
      err('maintenanceUntil', '維護截止時間必須為含時區的 ISO 8601 格式(或 null)');
    } else {
      out.maintenanceUntil = o.maintenanceUntil.trim();
    }
  } else {
    out.maintenanceUntil = null;
  }

  // 9. clockSkewSec
  if (o.clockSkewSec !== undefined) {
    if (typeof o.clockSkewSec !== 'number' || !Number.isInteger(o.clockSkewSec) || o.clockSkewSec < 0 || o.clockSkewSec > 600) {
      err('clockSkewSec', '跨資料源時鐘誤差容許秒數必須為 0–600 的整數');
    } else {
      out.clockSkewSec = o.clockSkewSec;
    }
  }

  // 10. adCorrelationEnabled(B1:DC 端 src_ip_raw 待實測,預設 false)
  if (o.adCorrelationEnabled !== undefined) {
    if (typeof o.adCorrelationEnabled !== 'boolean') {
      err('adCorrelationEnabled', 'AD 4625/4771 對應開關必須為布林值');
    } else {
      out.adCorrelationEnabled = o.adCorrelationEnabled;
    }
  }

  // 11. fileLogSilentEnabled(B3:NF-7 預設停用,NQ26 只收 Move/Delete/Rename)
  if (o.fileLogSilentEnabled !== undefined) {
    if (typeof o.fileLogSilentEnabled !== 'boolean') {
      err('fileLogSilentEnabled', 'NF-7 檔案日誌靜默偵測開關必須為布林值');
    } else {
      out.fileLogSilentEnabled = o.fileLogSilentEnabled;
    }
  }

  return errors.length > 0 ? { config: null, errors } : { config: out, errors: [] };
}

/** 依五類清單現況產生「已設定 / 未設定」與受影響規則標示(NQ5) */
export function buildListStatus(cfg: NormalizedNasConfig): NasListStatusMap {
  const item = (
    key: NasListKey,
    count: number,
    affectedRules: readonly string[],
    degradedBehavior: string,
  ): NasListStatusItem => ({
    key,
    configured: count > 0,
    count,
    status: count > 0 ? 'configured' : 'unset',
    label: count > 0 ? '已設定' : '未設定',
    affectedRules,
    degradedBehavior,
  });

  return {
    sensitiveShares: item('sensitiveShares', cfg.sensitiveShares.length, ['NF-5', 'NF-6', 'NC-3'], '未設定時 NF-5 不執行，NF-6 不升級敏感資料夾為 critical，NC-3 不區分敏感資料夾'),
    adminAccounts: item('adminAccounts', cfg.adminAccounts.length, ['NA-6', 'NC-1'], '未設定時 NA-6 不判斷管理員登入'),
    serviceAccounts: item('serviceAccounts', cfg.serviceAccounts.length, ['NF-1', 'NF-2', 'NF-3', 'NF-5', 'NF-6'], '未設定時 NF-1 ~ NF-6 無服務帳號白名單（排程或同步帳號可能產生較多誤報）'),
    itAdminIps: item('itAdminIps', cfg.itAdminIps.length, ['NA-6', 'NA-7'], '未設定時 NA-6 / NA-7 不因來源屬 IT 管理網段而降級嚴重度'),
    allowedPackages: item('allowedPackages', cfg.allowedPackages.length, ['NB-5'], '未設定時 NB-5 僅記錄 info，不判為清單外套件'),
    expectedBackupJobs: item('expectedBackupJobs', cfg.expectedBackupJobs.length, ['NB-4'], '未設定時 NB-4 不執行缺漏檢查'),
  };
}

export interface NasSettingsActor {
  emp: string;
  name: string;
}

export function createNasSettingsService(deps: {
  store: NasStore;
  now?: () => number;
  onUpdated?: () => void;
}) {
  const now = deps.now ?? Date.now;

  function get(): NasSettingsView {
    const history = deps.store.readHistory();
    let raw: NasConfigFile | null;
    try {
      raw = deps.store.readConfig();
    } catch {
      const def = defaultNasConfig();
      return {
        version: 0,
        source: 'invalid',
        updatedAt: null,
        updatedBy: null,
        config: def,
        listStatus: buildListStatus(def),
        history,
        errors: [{ field: '', message: '設定檔不是合法的 JSON' }],
      };
    }
    if (raw === null) {
      const def = defaultNasConfig();
      return {
        version: 0,
        source: 'default',
        updatedAt: null,
        updatedBy: null,
        config: def,
        listStatus: buildListStatus(def),
        history,
      };
    }
    const ver = typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version >= 0 ? raw.version : 0;
    const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
    const updatedBy =
      raw.updatedBy && typeof raw.updatedBy === 'object' && typeof raw.updatedBy.emp === 'string'
        ? { emp: raw.updatedBy.emp, name: typeof raw.updatedBy.name === 'string' ? raw.updatedBy.name : raw.updatedBy.emp }
        : null;
    const checked = validateNasConfig(raw);
    if (!checked.config) {
      const def = defaultNasConfig();
      return {
        version: ver,
        source: 'invalid',
        updatedAt,
        updatedBy,
        config: def,
        listStatus: buildListStatus(def),
        history,
        errors: checked.errors.slice(0, 50),
      };
    }
    return {
      version: ver,
      source: 'file',
      updatedAt,
      updatedBy,
      config: checked.config,
      listStatus: buildListStatus(checked.config),
      history,
    };
  }

  function save(body: { version: number } & Record<string, unknown>, actor: NasSettingsActor): NasSettingsView {
    const cur = get();
    if (body.version !== cur.version) {
      throw new AppError(409, 'NETOPS_NAS_SETTINGS_VERSION_CONFLICT', 'NAS 設定已被其他人修改，請重新載入後再儲存', {
        currentVersion: cur.version,
      });
    }
    const checked = validateNasConfig(body);
    if (!checked.config) {
      throw new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', checked.errors);
    }
    const ts = new Date(now());
    const nextVersion = cur.version + 1;
    const fileObj: NasConfigFile = {
      version: nextVersion,
      updatedAt: ts.toISOString(),
      updatedBy: { emp: actor.emp, name: actor.name },
      sensitiveShares: checked.config.sensitiveShares,
      adminAccounts: checked.config.adminAccounts,
      serviceAccounts: checked.config.serviceAccounts,
      itAdminIps: checked.config.itAdminIps,
      allowedPackages: checked.config.allowedPackages,
      expectedBackupJobs: checked.config.expectedBackupJobs,
      offHours: checked.config.offHours,
      thresholds: checked.config.thresholds,
      ransomNotePatterns: checked.config.ransomNotePatterns,
      dangerousExtensions: checked.config.dangerousExtensions,
      hashLeakExtensions: checked.config.hashLeakExtensions,
      countOnlyExtensions: checked.config.countOnlyExtensions,
      dangerousAllowShares: checked.config.dangerousAllowShares,
      codeFileExtensions: checked.config.codeFileExtensions,
      packageDirMarkers: checked.config.packageDirMarkers,
      codeBurstEnabled: checked.config.codeBurstEnabled,
      maintenanceUntil: checked.config.maintenanceUntil,
      clockSkewSec: checked.config.clockSkewSec,
      adCorrelationEnabled: checked.config.adCorrelationEnabled,
      fileLogSilentEnabled: checked.config.fileLogSilentEnabled,
    };
    deps.store.saveConfig(fileObj, cur.version, ts);
    deps.onUpdated?.();
    return {
      version: nextVersion,
      source: 'file',
      updatedAt: fileObj.updatedAt ?? null,
      updatedBy: fileObj.updatedBy ?? null,
      config: checked.config,
      listStatus: buildListStatus(checked.config),
      history: deps.store.readHistory(),
    };
  }

  return { get, save };
}

export type NasSettingsService = ReturnType<typeof createNasSettingsService>;
