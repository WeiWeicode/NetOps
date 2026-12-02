/**
 * IP 對照表單筆編輯的前端檢查(IMPL-PLAN AC3、AV-4;後端 modules/ip-names/core.ts parseIp / normalizeInput 會再檢查一次):
 * IPv4 或 IPv4 網段,不接受前導 0;第一版不支援 IPv6;工號 / 部門代號僅允許英數、底線與連字號
 */
const IP_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(\/(3[0-2]|[12]?\d))?$/;
const CODE_RE = /^[A-Za-z0-9_-]*$/;

export function ipFieldError(raw: string): string {
  const v = raw.trim().replace(/／/g, '/');
  if (!v) return '請輸入 IP 或網段';
  if (v.includes(':')) return '目前只支援 IPv4';
  return IP_RE.test(v) ? '' : '格式例:10.10.1.5 或 10.10.1.0/24';
}

export function codeFieldError(raw: string, label: string, max = 20): string {
  const v = raw.trim();
  if (!v) return '';
  if (v.length > max) return `${label}最多 ${max} 字`;
  return CODE_RE.test(v) ? '' : `${label}只能有英文、數字、底線與連字號`;
}

/** 判斷 SmartIT 最後回報時間是否超過 30 天(可能過期) */
export const STALE_DAYS = 30;
export function isLastSeenStale(lastSeenAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!lastSeenAt) return false;
  const ts = Date.parse(lastSeenAt);
  if (Number.isNaN(ts)) return false;
  return nowMs - ts > STALE_DAYS * 86_400_000;
}
