/**
 * Windows 產品生命週期(SI-2;docs/SMARTIT-PLAN.md §5.1):依 SmartIT 的 os、os_display_version、os_build 判斷版本與支援期限。純函式。
 *   - 日期取自微軟產品生命週期頁(Modern Lifecycle / Fixed Lifecycle);Windows 11 26H2 尚未公告,依慣例推估(estimated = true),上線前要核對
 *   - Windows 10 / 11:Home、Pro、Pro for Workstations、Pro Education 走 pro 期限;Enterprise、Education、IoT Enterprise(非 LTSC)走 enterprise 期限(多 12 個月)
 *   - LTSC / LTSB、Server 走固定生命週期(依組建判斷)
 *   - 版本優先用 os_display_version,沒有時用組建主號對照
 */

export type OsFamily = 'win11' | 'win10' | 'win10-ltsc' | 'server' | 'legacy' | 'unknown';

export interface OsInfo {
  family: OsFamily;
  /** 顯示用產品名稱(例 Windows 11 Pro) */
  product: string;
  /** 功能更新版本(例 25H2);Server / 舊版為 null */
  version: string | null;
  /** 組建主號(例 26200) */
  build: number | null;
  /** 組建修訂號(例 9974);沒有時 null */
  revision: number | null;
  /** 支援期限(YYYY-MM-DD,台灣日期);查不到時 null */
  supportEnd: string | null;
  /** 支援期限是推估值(微軟尚未公告) */
  estimated: boolean;
  /** 到期後可購 ESU 的最後日期(Windows 10 22H2 商用 ESU 第 3 年、Server 2012 / R2 ESU);沒有時 null */
  esuEnd: string | null;
}

/** Windows 10 組建主號 → 版本 */
const WIN10_BUILD: Record<number, string> = {
  10240: '1507',
  10586: '1511',
  14393: '1607',
  15063: '1703',
  16299: '1709',
  17134: '1803',
  17763: '1809',
  18362: '1903',
  18363: '1909',
  19041: '2004',
  19042: '20H2',
  19043: '21H1',
  19044: '21H2',
  19045: '22H2',
};

/** Windows 11 組建主號 → 版本(26300 = 26H2) */
const WIN11_BUILD: Record<number, string> = {
  22000: '21H2',
  22621: '22H2',
  22631: '23H2',
  26100: '24H2',
  26200: '25H2',
  26300: '26H2',
};

/** Windows 10 Home / Pro 系列支援期限 */
const WIN10_PRO: Record<string, string> = {
  '1507': '2017-05-09',
  '1511': '2017-10-10',
  '1607': '2018-04-10',
  '1703': '2018-10-09',
  '1709': '2019-04-09',
  '1803': '2019-11-12',
  '1809': '2020-11-10',
  '1903': '2020-12-08',
  '1909': '2021-05-11',
  '2004': '2021-12-14',
  '20H2': '2022-05-10',
  '21H1': '2022-12-13',
  '21H2': '2023-06-13',
  '22H2': '2025-10-14',
};

/** Windows 10 Enterprise / Education 支援期限 */
const WIN10_ENT: Record<string, string> = {
  ...WIN10_PRO,
  '1607': '2019-04-09',
  '1703': '2019-10-08',
  '1709': '2020-10-13',
  '1803': '2021-05-11',
  '1809': '2021-05-11',
  '1909': '2022-05-10',
  '20H2': '2023-05-09',
  '21H2': '2024-06-11',
};

/** Windows 11 Home / Pro 系列支援期限(26H2 推估) */
const WIN11_PRO: Record<string, string> = {
  '21H2': '2023-10-10',
  '22H2': '2024-10-08',
  '23H2': '2025-11-11',
  '24H2': '2026-10-13',
  '25H2': '2027-10-12',
  '26H2': '2028-10-10',
};

/** Windows 11 Enterprise / Education 支援期限(26H2 推估) */
const WIN11_ENT: Record<string, string> = {
  '21H2': '2024-10-08',
  '22H2': '2025-10-14',
  '23H2': '2026-11-10',
  '24H2': '2027-10-12',
  '25H2': '2028-10-10',
  '26H2': '2029-10-09',
};

const ESTIMATED = new Set(['26H2']);

/** Windows 10 LTSB / LTSC(依組建;一般 LTSC,不是 IoT) */
const LTSC_BUILD: Record<number, { name: string; end: string }> = {
  10240: { name: 'LTSB 2015', end: '2025-10-14' },
  14393: { name: 'LTSB 2016', end: '2026-10-13' },
  17763: { name: 'LTSC 2019', end: '2029-01-09' },
  19044: { name: 'LTSC 2021', end: '2027-01-12' },
};

/** Windows Server(依組建) */
const SERVER_BUILD: { build: number; name: string; end: string; esuEnd?: string }[] = [
  { build: 7601, name: '2008 R2', end: '2020-01-14' },
  { build: 9200, name: '2012', end: '2023-10-10', esuEnd: '2026-10-13' },
  { build: 9600, name: '2012 R2', end: '2023-10-10', esuEnd: '2026-10-13' },
  { build: 14393, name: '2016', end: '2027-01-12' },
  { build: 17763, name: '2019', end: '2029-01-09' },
  { build: 20348, name: '2022', end: '2031-10-14' },
  { build: 26100, name: '2025', end: '2034-10-10' },
];

/** 舊版用戶端(固定生命週期) */
const LEGACY: { match: RegExp; end: string; esuEnd?: string }[] = [
  { match: /windows\s*xp/i, end: '2014-04-08' },
  { match: /windows\s*vista/i, end: '2017-04-11' },
  { match: /windows\s*7/i, end: '2020-01-14', esuEnd: '2023-01-10' },
  { match: /windows\s*8\.1/i, end: '2023-01-10' },
  { match: /windows\s*8(?!\.)/i, end: '2016-01-12' },
];

/** Windows 10 22H2 商用 ESU 最後一年 */
const WIN10_ESU_END = '2028-10-10';

/** "19045.6456" / "7601" → [主號, 修訂號] */
export function parseBuild(raw: string | null | undefined): { build: number | null; revision: number | null } {
  const m = /^(\d{4,6})(?:\.(\d{1,6}))?/.exec(String(raw ?? '').trim());
  if (!m) return { build: null, revision: null };
  return { build: Number(m[1]), revision: m[2] === undefined ? null : Number(m[2]) };
}

const isEnterprise = (os: string) => /enterprise|education|企業|教育/i.test(os) && !/pro\s*education/i.test(os);

/** 判斷 OS 與支援期限 */
export function classifyOs(osRaw: string | null | undefined, displayVersion: string | null | undefined, buildRaw: string | null | undefined): OsInfo {
  const os = String(osRaw ?? '').replace(/\s+/g, ' ').trim();
  const { build, revision } = parseBuild(buildRaw);
  const dv = String(displayVersion ?? '').trim().toUpperCase();
  const base = { product: os || '未知', build, revision, estimated: false, esuEnd: null };

  if (/server/i.test(os)) {
    const hit = SERVER_BUILD.find((s) => s.build === build) ?? SERVER_BUILD.find((s) => os.includes(s.name) && (s.name !== '2012' || !/r2/i.test(os)));
    return { ...base, family: 'server', version: null, supportEnd: hit?.end ?? null, esuEnd: hit?.esuEnd ?? null };
  }
  if (/windows 10/i.test(os) && /ltsc|ltsb/i.test(os)) {
    const hit = build !== null ? LTSC_BUILD[build] : undefined;
    return { ...base, family: 'win10-ltsc', version: hit?.name ?? null, supportEnd: hit?.end ?? null };
  }
  if (/windows 11/i.test(os) || (build !== null && build >= 22000 && /windows/i.test(os) && !/windows 10/i.test(os))) {
    const version = /^\d\dH\d$/.test(dv) ? dv : build !== null ? (WIN11_BUILD[build] ?? null) : null;
    const table = isEnterprise(os) ? WIN11_ENT : WIN11_PRO;
    return { ...base, family: 'win11', version, supportEnd: version ? (table[version] ?? null) : null, estimated: version !== null && ESTIMATED.has(version) };
  }
  if (/windows 10/i.test(os)) {
    const version = /^(\d{4}|\d\dH\d)$/.test(dv) ? dv : build !== null ? (WIN10_BUILD[build] ?? null) : null;
    const table = isEnterprise(os) ? WIN10_ENT : WIN10_PRO;
    return { ...base, family: 'win10', version, supportEnd: version ? (table[version] ?? null) : null, esuEnd: version === '22H2' ? WIN10_ESU_END : null };
  }
  const legacy = LEGACY.find((l) => l.match.test(os));
  if (legacy) return { ...base, family: 'legacy', version: null, supportEnd: legacy.end, esuEnd: legacy.esuEnd ?? null };
  return { ...base, family: 'unknown', version: null, supportEnd: null };
}
