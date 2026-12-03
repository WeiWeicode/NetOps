/**
 * IP 對照表(docs/API.md §11;IMPL-PLAN AC3)。讀取 / 匯出 / 範本 netops.ip-name.read,編輯 / 匯入 netops.ip-name.write
 * (畫面節點 netops.ip-name-page.read / .write,只給網管)。PA 畫面的名稱不走這裡(見 composables/ipNames.ts)。
 */
import { download, http } from './gateway';

export const DEVICE_TYPES = ['筆電', '桌機', '伺服器', '印表機', '網路設備', '其他'] as const;
export const IP_NAME_LIMITS = { name: 50, department: 50, device: 100, note: 200, employeeId: 20, deptCode: 20 } as const;
/** 上傳檔上限(後端 IMPORT_MAX_BYTES) */
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;

export type IpNameSource = 'manual' | 'import' | 'smartit';
export type ImportMode = 'merge' | 'replace';
export type ImportField = 'ip' | 'employeeId' | 'name' | 'deptCode' | 'department' | 'device' | 'deviceType' | 'note';

export interface IpNameEntry {
  id: string;
  ip: string;
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  device: string;
  deviceType: string;
  note: string;
  source: IpNameSource;
  lastSeenAt: string | null;
  updatedAt: string;
  updatedBy: string;
}
export interface IpNameList {
  items: IpNameEntry[];
  total: number;
  page: number;
  pageSize: number;
  version: number;
}
export interface IpNameLabel {
  name: string;
  department: string;
  device: string;
  deviceType: string;
}
export type IpNameBody = Pick<IpNameEntry, 'ip' | 'employeeId' | 'name' | 'deptCode' | 'department' | 'device' | 'deviceType' | 'note'>;

export interface ImportChange {
  before: IpNameEntry;
  after: IpNameEntry;
  fields: ImportField[];
}

export interface ImportPreview {
  id: string;
  fileName: string;
  mode: ImportMode;
  fields: ImportField[];
  total: number;
  skipped: number;
  errors: { row: number; ip: string; message: string }[];
  counts: { added: number; changed: number; removed: number; unchanged: number };
  diff: { added: IpNameEntry[]; changed: ImportChange[]; removed: IpNameEntry[]; unchanged: number };
  expiresAt: string;
}

export type SmartItWarningKind =
  | 'not-employee'
  | 'not-in-nana'
  | 'multi-dept'
  | 'ip-conflict'
  | 'overwrite-manual'
  | 'invalid-ip'
  | 'invalid-time';

export interface SmartItWarning {
  kind: SmartItWarningKind;
  ip: string;
  account: string;
  message: string;
}

export interface SmartItOptional {
  ip: string;
  account: string;
  kind: 'not-employee' | string;
  before: IpNameEntry | null;
  after: IpNameEntry;
  fields: ImportField[];
}

export interface SmartItCounts {
  added: number;
  changed: number;
  unchanged: number;
  touched: number;
  warnings: number;
  /** 可勾選的警告列數(AC-09;舊後端可能缺此欄) */
  optional?: number;
}

export interface SmartItStats {
  rows: number;
  live: number;
  ips: number;
  proposed: number;
}

export interface SmartItStatus {
  enabled: boolean;
  scheduleAt: string | null;
  nextRunAt: string | null;
  running: boolean;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
  lastResult: { counts: SmartItCounts; stats: SmartItStats } | null;
  pending: {
    id: string;
    createdAt: string;
    trigger: 'schedule' | 'manual';
    counts: SmartItCounts;
    stale: boolean;
  } | null;
}

export interface SmartItPending {
  id: string;
  createdAt: string;
  trigger: 'schedule' | 'manual';
  baseVersion: number;
  stale: boolean;
  counts: SmartItCounts;
  stats: SmartItStats;
  added: IpNameEntry[];
  changed: ImportChange[];
  warnings: SmartItWarning[];
  /** 可勾選寫入的警告列(AC-09;舊後端可能缺此欄) */
  optional?: SmartItOptional[];
}

export interface SmartItConfirmResult {
  added: number;
  changed: number;
  skipped: number;
  optional?: number;
  optionalSkipped?: number;
  total: number;
}

const path = (id: string) => `/api/netops/ip-names/${encodeURIComponent(id)}` as const;

/** ArrayBuffer → base64(分段,避免大檔 String.fromCharCode 參數過多) */
export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 副檔名 → 匯入格式;不支援回 null */
export const importFormatOf = (fileName: string): 'csv' | 'xlsx' | null => {
  const ext = fileName.toLowerCase().split('.').pop();
  return ext === 'xlsx' ? 'xlsx' : ext === 'csv' ? 'csv' : null;
};

export const ipNames = {
  /** 有關鍵字時用 POST 搜尋(姓名不放進網址與存取日誌) */
  list: (q: string, page: number, pageSize: number) =>
    q.trim()
      ? http.post<IpNameList>('/api/netops/ip-name-searches', { q: q.trim(), page, pageSize })
      : http.get<IpNameList>('/api/netops/ip-names', { query: { page, pageSize } }),
  /** SG-4:依 IP 查名稱(最多 200 個;netops.ip-name.read,沒有權限 403)。只回查得到的 */
  lookup: (ips: string[]) => http.post<{ names: Record<string, IpNameLabel> }>('/api/netops/ip-name-lookups', { ips }),
  create: (body: IpNameBody) => http.post<IpNameEntry>('/api/netops/ip-names', body),
  update: (id: string, body: IpNameBody) => http.put<IpNameEntry>(path(id), body),
  remove: (id: string) => http.delete(path(id)),
  exportFile: (format: 'xlsx' | 'csv') => download('/api/netops/ip-names', { format }, `IP對照表.${format}`),
  template: (format: 'xlsx' | 'csv') => download('/api/netops/ip-name-template', { format }, `IP對照表_範本.${format}`),
  preview: (fileName: string, format: 'csv' | 'xlsx', data: string, mode: ImportMode = 'merge') =>
    http.post<ImportPreview>('/api/netops/ip-name-imports', { fileName, format, data, mode }),
  confirm: (id: string) =>
    http.post<{ added: number; changed: number; removed: number; unchanged: number; total: number; mode: ImportMode }>(
      `/api/netops/ip-name-imports/${encodeURIComponent(id)}/confirm`,
    ),
  discard: (id: string) => http.delete(`/api/netops/ip-name-imports/${encodeURIComponent(id)}`),
  /** AV-1:SmartIT / NaNa 比對(5 支 API) */
  smartItStatus: () => http.get<SmartItStatus>('/api/netops/ip-name-smartit-status'),
  smartItCompare: () => http.post<SmartItStatus>('/api/netops/ip-name-smartit-comparisons'),
  smartItPending: () => http.get<SmartItPending>('/api/netops/ip-name-smartit-pending'),
  smartItConfirm: (id: string, ips?: string[]) =>
    http.post<SmartItConfirmResult>(`/api/netops/ip-name-smartit-pending/${encodeURIComponent(id)}/confirm`, ips ? { ips } : {}),
  smartItDiscard: (id: string) => http.delete(`/api/netops/ip-name-smartit-pending/${encodeURIComponent(id)}`),
};
