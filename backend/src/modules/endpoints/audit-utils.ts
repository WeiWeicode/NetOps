/**
 * SmartIT 端點稽核純函式(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   - 期間驗證(預設 7 天、最長 90 天)、是否跨 30 天封存門檻(決定是否 UNION ALL *_history)
 *   - 各表日期字串轉換(yyyyMMdd + time、17 碼 yyyyMMddHHmmssfff)
 *   - LIKE 跳脫(% / _ / [ / \)
 *   - 軟體名稱去尾端版本號正規化(供 Top 20 安裝排行)
 *   - USB 政策對應(deny_external: R 唯讀 / Y 禁止 / N 允許)
 */
import { AppError } from '../../errors.js';
import { daysBetween, taipeiDay } from './winupdate.js';

export const DEFAULT_AUDIT_DAYS = 7;
export const MAX_AUDIT_DAYS = 90;
/** current 表保留約 30 天;起始日距今 >= 30 天時才 UNION ALL *_history */
export const HISTORY_THRESHOLD_DAYS = 30;
/** P8 單日外傳大量門檻(MB,可由 NETOPS_AUDIT_BULK_UPLOAD_MB 覆寫) */
export const DEFAULT_BULK_UPLOAD_MB_PER_DAY = 100;

export const USB_CHANGE_TYPES = [
  'USB ADD',
  'USB Remove',
  'Portable ADD',
  'Portable Remove',
  'Portable Initial',
] as const;

export const SOFTWARE_CHANGE_TYPES = [
  'SOFTWARE_CHANGE_TYPE_ADD',
  'SOFTWARE_CHANGE_TYPE_REMOVE',
] as const;

export type UsbPolicyKind = 'readonly' | 'deny' | 'allow' | 'unknown';

export interface AuditDateRange {
  from: string;
  to: string;
  days: number;
  /** true 表示起始日跨到 30 天前,查詢需 UNION ALL *_history */
  includeHistory: boolean;
  fromYmd8: string;
  toYmd8: string;
  from17: string;
  to17: string;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidYmd(ymd: string): boolean {
  const m = YMD_RE.exec(ymd);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function addDaysYmd(ymd: string, delta: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + delta * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 解析並驗證稽核查詢期間(from / to,預設近 7 天,最長 90 天)。
 * 超過 90 天回 400 NETOPS_AUDIT_RANGE_TOO_LONG;格式錯誤或 from > to 回 400 VALIDATION_FAILED。
 */
export function resolveAuditRange(
  input: { from?: string; to?: string },
  nowMs: number = Date.now(),
): AuditDateRange {
  const today = taipeiDay(nowMs);
  const rawTo = String(input.to ?? '').trim();
  const rawFrom = String(input.from ?? '').trim();

  const to = rawTo || today;
  const from = rawFrom || addDaysYmd(to, -(DEFAULT_AUDIT_DAYS - 1));

  if (!isValidYmd(from) || !isValidYmd(to)) {
    throw new AppError(400, 'VALIDATION_FAILED', '日期格式必須為 YYYY-MM-DD(且為有效日期)');
  }
  if (from > to) {
    throw new AppError(400, 'VALIDATION_FAILED', '起始日期不可晚於結束日期');
  }
  const days = daysBetween(from, to) + 1;
  if (days > MAX_AUDIT_DAYS) {
    throw new AppError(400, 'NETOPS_AUDIT_RANGE_TOO_LONG', `查詢期間最長含起訖共 ${MAX_AUDIT_DAYS} 天(目前 ${days} 天)`);
  }

  const daysAgo = daysBetween(from, today);
  const includeHistory = daysAgo >= HISTORY_THRESHOLD_DAYS;
  const fromYmd8 = from.replaceAll('-', '');
  const toYmd8 = to.replaceAll('-', '');

  return {
    from,
    to,
    days,
    includeHistory,
    fromYmd8,
    toYmd8,
    from17: `${fromYmd8}000000000`,
    to17: `${toYmd8}235959999`,
  };
}

/** 跳脫 MSSQL LIKE 萬用字元(\、%、_、[),搭配 `ESCAPE '\'` 使用 */
export function escapeLike(raw: string): string {
  return raw.replace(/[\\_%[]/g, (ch) => `\\${ch}`);
}

/**
 * 轉換 SmartIT 稽核表的日期與時間字串為 `YYYY-MM-DD HH:mm:ss` 或 `YYYY-MM-DD`:
 *   - `dateStr = '20261207'`, `timeStr = '093012000'` / `'093012000000'` / `'093012'`
 *   - 或單一 17 碼 `dateStr = '20261207093012123'`
 */
export function formatAuditDateTime(dateStr: string | null | undefined, timeStr?: string | null): string | null {
  const d = String(dateStr ?? '').trim();
  if (/^\d{14}(\d{3})?$/.test(d)) {
    const ymd = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    if (!isValidYmd(ymd)) return null;
    return `${ymd} ${d.slice(8, 10)}:${d.slice(10, 12)}:${d.slice(12, 14)}`;
  }
  if (/^\d{8}$/.test(d)) {
    const ymd = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    if (!isValidYmd(ymd)) return null;
    const t = String(timeStr ?? '').trim();
    if (/^\d{6,}$/.test(t)) {
      return `${ymd} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
    }
    return ymd;
  }
  return null;
}

/** 格式化 8 碼 YYYYMMDD 為 YYYY-MM-DD */
export function formatYmd8(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim().slice(0, 8);
  if (!/^\d{8}$/.test(s)) return null;
  const ymd = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return isValidYmd(ymd) ? ymd : null;
}

/**
 * P7 軟體名稱去尾端版本號正規化(供 Top 20 安裝排行彙總):
 *   - `Google Chrome (131.0.6778.86)` → `Google Chrome`
 *   - `7-Zip 24.08 (x64) (24.08.00.0)` → `7-Zip 24.08 (x64)` → 若尾端括號像版本號(數字/點/底線/v 開頭)就去掉
 *   - 連續多個尾端版本括號(如 `(64-bit) (1.2.3)`)只移除版本號括號,保留產品名稱
 */
export function normalizeSoftwareBaseName(raw: string | null | undefined): string {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '(未命名軟體)';
  // 反覆剝除尾端括號內含版本號格式(例 (131.0.6778.86)、(v2.4.1)、(2026.11)、(1.0_beta))
  const tailVerRe = /\s*\(\s*v?\d[\w.\-+ ]*\s*\)\s*$/i;
  while (tailVerRe.test(s)) {
    const next = s.replace(tailVerRe, '').trim();
    if (!next) break;
    s = next;
  }
  return s;
}

/** P7 USB 政策對照(policy.deny_external: R=唯讀、Y=禁止、N=允許,對不到為 unknown 畫面顯示 —) */
export function mapUsbPolicy(denyExternal: string | null | undefined): UsbPolicyKind {
  const v = String(denyExternal ?? '').trim().toUpperCase();
  if (v === 'R') return 'readonly';
  if (v === 'Y') return 'deny';
  if (v === 'N') return 'allow';
  return 'unknown';
}

/** P9 授權超用判定:授權數為 0 或 null 時視為「未維護」,不判定超用 */
export function isLicenseOverused(installedPcs: number, licenseCount: number | null): boolean {
  if (licenseCount === null || licenseCount <= 0) return false;
  return installedPcs > licenseCount;
}
