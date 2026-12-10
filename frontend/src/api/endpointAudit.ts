/**
 * SmartIT 端點稽核 API 封裝(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   - 獨立權限 netops.endpoint-audit.read(只給 netops-admin;K1)
 *   - P8 外傳檔案統計只出統計排行,絕無檔名、網址、路徑(K2)
 */
import { download, http, type Query } from './gateway';

export type UsbPolicyKind = 'readonly' | 'deny' | 'allow' | 'unknown';

export interface AuditPerson {
  account: string | null;
  employeeId: string | null;
  name: string | null;
  department: string | null;
}

export interface UsbAuditItem {
  time: string | null;
  serial: string;
  computerName: string;
  user: AuditPerson;
  changeType: string;
  deviceName: string | null;
  volSerial: string | null;
  usbPolicy: UsbPolicyKind;
}

export interface UsbAuditResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  cards: { insertCount: number; computerCount: number; portableCount: number };
  items: UsbAuditItem[];
  total: number;
  page: number;
  pageSize: number;
  topComputers: { serial: string; computerName: string; count: number }[];
  topUsers: { account: string; name: string | null; department: string | null; count: number }[];
}

export interface SoftwareChangeItem {
  time: string | null;
  serial: string;
  computerName: string;
  user: AuditPerson;
  action: 'add' | 'remove';
  changeType: string;
  softwareName: string;
  publisher: string | null;
}

export interface SoftwareChangeResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  cards: { addCount: number; removeCount: number; computerCount: number };
  items: SoftwareChangeItem[];
  total: number;
  page: number;
  pageSize: number;
  topInstalled: { name: string; count: number }[];
}

export interface UploadDailyPoint {
  day: string;
  imCount: number;
  imBytes: number;
  webCount: number;
  webBytes: number;
  totalCount: number;
  totalBytes: number;
}

export interface UploadRankUser {
  account: string;
  name: string | null;
  department: string | null;
  count: number;
  bytes: number;
  imCount: number;
  webCount: number;
  maxDayBytes: number;
  maxDay: string | null;
  bulkDays: number;
  isBulk: boolean;
}

export interface UploadRankComputer {
  serial: string;
  computerName: string;
  count: number;
  bytes: number;
  imCount: number;
  webCount: number;
  maxDayBytes: number;
  maxDay: string | null;
  bulkDays: number;
  isBulk: boolean;
}

export interface UploadStatsResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  bulkThresholdMb: number;
  cards: { totalCount: number; totalBytes: number; userCount: number; bulkUserCount: number };
  dailyTrend: UploadDailyPoint[];
  channels: { source: 'im' | 'web'; channel: string; count: number; bytes: number }[];
  topUsers: UploadRankUser[];
  topComputers: UploadRankComputer[];
}

export interface AuthorizedSoftwareItem {
  key: string;
  name: string;
  authorizeType: string | null;
  installedPcs: number;
  assignedLicenses: number;
  licenseCount: number | null;
  licenseUnmaintained: boolean;
  overused: boolean;
}

export interface LicenseOverviewResponse {
  generatedAt: string;
  authorized: AuthorizedSoftwareItem[];
  uncategorized: {
    items: { softwareName: string; publisher: string | null; installedPcs: number }[];
    total: number;
    page: number;
    pageSize: number;
  };
}

export interface SoftwareComputerItem {
  serial: string;
  computerName: string;
  ip: string | null;
  user: AuditPerson;
  softwareName: string | null;
  version: string | null;
  installDate: string | null;
}

export const USB_POLICY_META: Record<UsbPolicyKind, { label: string; tone: string }> = {
  readonly: { label: '唯讀(R)', tone: 'info' },
  deny: { label: '禁止(Y)', tone: 'danger' },
  allow: { label: '允許(N)', tone: 'success' },
  unknown: { label: '—', tone: 'neutral' },
};

export const AUTHORIZE_TYPE_LABEL: Record<string, string> = {
  CopyrightSoftware: '版權軟體',
  FreeSoftware: '免費軟體',
  OtherSoftware: '其他軟體',
};

/** O6: 軟體異動代碼中文對照(未對到的代碼原樣顯示) */
export const SOFTWARE_CHANGE_TYPE_LABEL: Record<string, string> = {
  SOFTWARE_CHANGE_TYPE_ADD: '安裝',
  SOFTWARE_CHANGE_TYPE_REMOVE: '移除',
};

export function softwareChangeTypeLabel(code: string): string {
  return SOFTWARE_CHANGE_TYPE_LABEL[code] ?? code;
}

/** O2: 計算起訖日期(含起訖)的天數;格式無效或 from > to 回 null */
export function inclusiveDaysBetween(from: string, to: string): number | null {
  const re = /^(\d{4})-(\d{2})-(\d{2})$/;
  const mf = re.exec(from.trim());
  const mt = re.exec(to.trim());
  if (!mf || !mt) return null;
  const fMs = Date.UTC(Number(mf[1]), Number(mf[2]) - 1, Number(mf[3]));
  const tMs = Date.UTC(Number(mt[1]), Number(mt[2]) - 1, Number(mt[3]));
  if (!Number.isFinite(fMs) || !Number.isFinite(tMs) || fMs > tMs) return null;
  return Math.round((tMs - fMs) / 86_400_000) + 1;
}

export interface MergedSoftwareComputer {
  serial: string;
  computerName: string;
  ip: string | null;
  user: AuditPerson;
  versions: string[];
  installDate: string | null;
}

/** 自然版本號排序(區段內純數字依數值比較,其餘依字典序) */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/([._-])/);
  const pb = b.split(/([._-])/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? '';
    const sb = pb[i] ?? '';
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : Number.NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : Number.NaN;
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    const cmp = sa.localeCompare(sb, 'en');
    if (cmp !== 0) return cmp;
  }
  return a.localeCompare(b, 'en');
}

/** O5: 軟體授權抽屜依電腦(serial)合併多個版本成一列,版本依版本排序去重 */
export function mergeSoftwareComputers(items: SoftwareComputerItem[]): MergedSoftwareComputer[] {
  const byKey = new Map<string, { base: SoftwareComputerItem; versions: Set<string>; installDate: string | null }>();
  for (const item of items) {
    const key = item.serial || item.computerName;
    let entry = byKey.get(key);
    if (!entry) {
      entry = { base: item, versions: new Set<string>(), installDate: item.installDate };
      byKey.set(key, entry);
    } else {
      if (!entry.base.ip && item.ip) entry.base = { ...entry.base, ip: item.ip };
      if (!entry.base.user.name && item.user.name) entry.base = { ...entry.base, user: item.user };
      if (item.installDate && (!entry.installDate || item.installDate > entry.installDate)) {
        entry.installDate = item.installDate;
      }
    }
    const ver = item.version?.trim();
    if (ver) entry.versions.add(ver);
  }
  return [...byKey.values()].map(({ base, versions, installDate }) => ({
    serial: base.serial,
    computerName: base.computerName,
    ip: base.ip,
    user: base.user,
    versions: [...versions].sort(compareVersions),
    installDate,
  }));
}

export function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

const cleanQuery = (q: Record<string, string | number | boolean | undefined>): Query =>
  Object.fromEntries(Object.entries(q).filter(([, v]) => v !== '' && v !== undefined && v !== null)) as Query;

export const endpointAuditApi = {
  usb: (q: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number }) =>
    http.get<UsbAuditResponse>('/api/netops/endpoint-audit/usb', { query: cleanQuery(q) }),
  exportUsb: (q: { from?: string; to?: string; changeType?: string; q?: string }) =>
    download('/api/netops/endpoint-audit/usb/export', cleanQuery(q), 'endpoint-audit-usb.csv'),

  softwareChanges: (q: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number }) =>
    http.get<SoftwareChangeResponse>('/api/netops/endpoint-audit/software-changes', { query: cleanQuery(q) }),
  exportSoftwareChanges: (q: { from?: string; to?: string; changeType?: string; q?: string }) =>
    download('/api/netops/endpoint-audit/software-changes/export', cleanQuery(q), 'endpoint-audit-software.csv'),

  uploads: (q: { from?: string; to?: string; sort?: 'bytes' | 'count' }) =>
    http.get<UploadStatsResponse>('/api/netops/endpoint-audit/uploads', { query: cleanQuery(q) }),
  exportUploads: (q: { from?: string; to?: string; sort?: 'bytes' | 'count'; scope?: 'users' | 'computers' | 'daily' }) =>
    download('/api/netops/endpoint-audit/uploads/export', cleanQuery(q), 'endpoint-audit-uploads.csv'),

  licenses: (q: { q?: string; page?: number; pageSize?: number; refresh?: boolean }) =>
    http.get<LicenseOverviewResponse>('/api/netops/endpoint-audit/licenses', { query: cleanQuery(q) }),
  softwareComputers: (kind: 'authorized' | 'uncategorized', key: string) =>
    http.get<{ items: SoftwareComputerItem[] }>('/api/netops/endpoint-audit/licenses/computers', { query: { kind, key } }),
};
