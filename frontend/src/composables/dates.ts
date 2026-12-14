/** 日期工具(YYYY-MM-DD,本地日期;總覽期間、帶條件到明細查詢共用) */

const pad = (n: number) => String(n).padStart(2, '0');

/** Date → YYYY-MM-DD(本地時區) */
export const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** from ~ to 的天數(含兩端);格式錯誤回 0 */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

/**
 * 總覽期間檢查:ok = 可以送出查詢;error = 要顯示的訊息(沒有已分析資料時不顯示,畫面另有空狀態)。
 * 沒有已分析資料時 from / to 是空的,不可送出(後端 from 必填,會回 400)。
 */
export function checkDayRange(from: string, to: string, hasDays: boolean, maxDays: number): { ok: boolean; error: string } {
  if (!from || !to) return { ok: false, error: hasDays ? '請選擇開始與結束日期' : '' };
  if (from > to) return { ok: false, error: '開始日期不可晚於結束日期' };
  if (daysBetween(from, to) > maxDays) return { ok: false, error: `期間最長 ${maxDays} 天` };
  return { ok: true, error: '' };
}

/**
 * P4(2026-12-11 驗收):草稿帶的查詢日期(YYYY-MM-DD)一律以台灣時間解讀,結束日含整天。
 * 草稿沒有 eventFrom / eventTo 時送 null,由後端從證據 data.from / data.to 推算(後端同樣以台灣時間解讀,incident/sources.ts)。
 */
export function taipeiEventRange(
  eventFrom: string | null | undefined,
  eventTo: string | null | undefined,
): { eventFrom: string | null; eventTo: string | null } {
  const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
  const pick = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const from = pick(eventFrom);
  const to = pick(eventTo);
  return {
    eventFrom: from && DATE_ONLY.test(from) ? `${from}T00:00:00.000+08:00` : from,
    eventTo: to && DATE_ONLY.test(to) ? `${to}T23:59:59.999+08:00` : to,
  };
}
