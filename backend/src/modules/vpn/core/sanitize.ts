/**
 * VPN 輸出清理與格式輔助(VP-3;VP-2 交接資安要求):
 *   - PA 來的字串來自網際網路上未驗證的用戶端:只用純文字輸出,移除 Unicode 格式字元(\p{Cf})與控制字元(\p{Cc})
 *   - Excel 公式注入防護:擋半形 = + - @、全形 ＝ ＋ － ＠、Tab、CR/LF(含前導空白 / 全形空白),加前置單引號
 *   - 時間統一以台灣時間(UTC+8)輸出 ISO 8601 或表格文字
 */
import { EMPLOYEE_ID } from '../../ip-names/account.js';
import type { VpnSessionRow } from '../../../infra/db/vpn-sessions.js';

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const FORMULA_PREFIX_RE = /^(?:[\t\r\n]|[ \u3000]*[=+\-@＝＋－＠])/;
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const CONTROL_CHARS_RE = /\p{Cc}/gu;

/** 清理 PA 字串:移除格式字元(\p{Cf},如 BiDi / 零寬字元)並將控制字元(\p{Cc})換成空白 */
export function cleanPaText(v: string | null | undefined): string {
  if (v === null || v === undefined) return '';
  return String(v).replace(FORMAT_CHARS_RE, '').replace(CONTROL_CHARS_RE, ' ');
}

/**
 * Excel 純文字儲存格防護:
 *   1. 先移除 \p{Cf}(避免用零寬字元藏在 '=' 前面繞過檢查)
 *   2. 在替換 \p{Cc} 前後各檢查一次是否以公式符號(= + - @ ＝ ＋ － ＠)或 Tab/CR/LF 開頭
 *   3. 命中時加前置單引號('),確保 Excel 不會當成公式執行
 */
export function safeExcelText(v: string | null | undefined): string {
  if (v === null || v === undefined) return '';
  const noFormat = String(v).replace(FORMAT_CHARS_RE, '');
  const leadingDanger = FORMULA_PREFIX_RE.test(noFormat);
  const cleaned = noFormat.replace(CONTROL_CHARS_RE, ' ');
  return leadingDanger || FORMULA_PREFIX_RE.test(cleaned) ? `'${cleaned}` : cleaned;
}

/** 判斷正規化後的帳號是否符合公司工號格式(1–2 碼英文 + 6 位數字,同 ip-names/account.ts EMPLOYEE_ID) */
export function isCompanyAccount(account: string): boolean {
  return EMPLOYEE_ID.test(account.trim().toUpperCase());
}

/** UTC 毫秒 → ISO 8601 含台灣時區(例 2026-12-09T09:30:00+08:00) */
export function formatTaipeiIso(ms: number): string {
  return `${new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
}

/** UTC 毫秒 → 台灣時間顯示文字(例 2026-12-09 09:30:00,Excel 用) */
export function formatTaipeiDateTime(ms: number): string {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/** 清理連線紀錄內所有來自 PA 的文字欄位 */
export function sanitizeSession(s: VpnSessionRow): VpnSessionRow {
  return {
    ...s,
    account: cleanPaText(s.account),
    accountRaw: cleanPaText(s.accountRaw),
    machine: cleanPaText(s.machine),
    publicIp: cleanPaText(s.publicIp),
    privateIp: cleanPaText(s.privateIp),
    region: cleanPaText(s.region),
    clientVer: cleanPaText(s.clientVer),
    os: cleanPaText(s.os),
  };
}

/** 匿名失敗清單(netops.vpn.read)白名單失敗分類碼(V3-M1:不暴露 PA error / description / auth 原文) */
export type VpnFailureReason = 'bad-credential' | 'existing-session' | 'client-error' | 'cert-error' | 'auth-other' | 'other';

export function classifyFailureReason(input: { eventId?: string; stage?: string; error?: string }): VpnFailureReason {
  const err = (input.error ?? '').toLowerCase();
  const eid = (input.eventId ?? '').toLowerCase();
  const stg = (input.stage ?? '').toLowerCase();

  if (/invalid username|invalid password|authentication failed|bad credential|wrong password/.test(err)) {
    return 'bad-credential';
  }
  if (/existing user session|already logged in/.test(err)) {
    return 'existing-session';
  }
  if (/internal client error|client error/.test(err)) {
    return 'client-error';
  }
  if (/cert|certificate|tls|ssl/.test(err)) {
    return 'cert-error';
  }
  if (eid === 'portal-auth' || eid === 'gateway-auth' || stg === 'login') {
    return 'auth-other';
  }
  return 'other';
}
