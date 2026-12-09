/**
 * 管理報告期間計算(RP-2;docs/INCIDENT-REPORT-PLAN.md §4.2、Q12)。
 * 一律以 Asia/Taipei 計算:週報(週一 00:00 – 週日 24:00,支援跨年 2026-W53 / 2027-W01)、
 * 月報(1日 – 月底,支援閏年 2/29 與去年同月 YoY)、季報(Q1–Q4)。
 */
import { AppError } from '../../errors.js';

export const REPORT_TYPES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

const TAIPEI_OFFSET_MS = 8 * 3_600_000;

export interface PeriodBounds {
  type: ReportType;
  periodKey: string;
  fromDay: string;
  toDay: string;
  fromIso: string;
  toIso: string;
  prevPeriodKey: string;
  prevFromDay: string;
  prevToDay: string;
  prevFromIso: string;
  prevToIso: string;
  yoyPeriodKey?: string;
  yoyFromDay?: string;
  yoyToDay?: string;
}

function fmtUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dayStartUtcIso(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`) - TAIPEI_OFFSET_MS;
  return new Date(ms).toISOString();
}

function dayEndUtcIso(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + 86_400_000 - 1 - TAIPEI_OFFSET_MS;
  return new Date(ms).toISOString();
}

/** ISO 週序(週一為一週起點):回傳該 ISO 週的週一 UTC 日期 */
export function isoWeekMonday(isoYear: number, isoWeek: number): Date {
  // Jan 4 永遠在 ISO Week 1 內
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = (jan4.getUTCDay() + 6) % 7; // 0 = 週一
  const week1MondayMs = jan4.getTime() - jan4Dow * 86_400_000;
  return new Date(week1MondayMs + (isoWeek - 1) * 7 * 86_400_000);
}

/** 將任意 UTC 日期(日期部分)轉成 ISO 週鍵 YYYY-Www */
export function dateToIsoWeekKey(d: Date): string {
  const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = (dt.getUTCDay() + 6) % 7; // 0 = Mon
  dt.setUTCDate(dt.getUTCDate() - dow + 3); // 該週的週四決定 ISO 年份
  const isoYear = dt.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = (jan4.getUTCDay() + 6) % 7;
  const week1Thu = jan4.getTime() - jan4Dow * 86_400_000 + 3 * 86_400_000;
  const weekNo = 1 + Math.round((dt.getTime() - week1Thu) / (7 * 86_400_000));
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

export function isoWeeksInYear(isoYear: number): number {
  const dec28 = new Date(Date.UTC(isoYear, 11, 28));
  return Number(dateToIsoWeekKey(dec28).slice(6));
}

export function parsePeriod(type: ReportType, periodKey: string): PeriodBounds {
  if (type === 'weekly') {
    const m = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(periodKey);
    if (!m) throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `週報期間格式錯誤(應為 YYYY-Www):${periodKey}`);
    const year = Number(m[1]);
    const week = Number(m[2]);
    if (week > isoWeeksInYear(year)) {
      throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `${year} 年沒有第 ${week} 週`);
    }
    const mon = isoWeekMonday(year, week);
    const sun = new Date(mon.getTime() + 6 * 86_400_000);
    const prevMon = new Date(mon.getTime() - 7 * 86_400_000);
    const prevSun = new Date(mon.getTime() - 86_400_000);
    const fromDay = fmtUtcDate(mon);
    const toDay = fmtUtcDate(sun);
    const prevFromDay = fmtUtcDate(prevMon);
    const prevToDay = fmtUtcDate(prevSun);
    return {
      type,
      periodKey,
      fromDay,
      toDay,
      fromIso: dayStartUtcIso(fromDay),
      toIso: dayEndUtcIso(toDay),
      prevPeriodKey: dateToIsoWeekKey(prevMon),
      prevFromDay,
      prevToDay,
      prevFromIso: dayStartUtcIso(prevFromDay),
      prevToIso: dayEndUtcIso(prevToDay),
    };
  }

  if (type === 'monthly') {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(periodKey);
    if (!m) throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `月報期間格式錯誤(應為 YYYY-MM):${periodKey}`);
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const first = new Date(Date.UTC(y, mo - 1, 1));
    const last = new Date(Date.UTC(y, mo, 0));
    const prevFirst = new Date(Date.UTC(y, mo - 2, 1));
    const prevLast = new Date(Date.UTC(y, mo - 1, 0));
    const yoyFirst = new Date(Date.UTC(y - 1, mo - 1, 1));
    const yoyLast = new Date(Date.UTC(y - 1, mo, 0));
    const fromDay = fmtUtcDate(first);
    const toDay = fmtUtcDate(last);
    const prevFromDay = fmtUtcDate(prevFirst);
    const prevToDay = fmtUtcDate(prevLast);
    return {
      type,
      periodKey,
      fromDay,
      toDay,
      fromIso: dayStartUtcIso(fromDay),
      toIso: dayEndUtcIso(toDay),
      prevPeriodKey: `${prevFirst.getUTCFullYear()}-${String(prevFirst.getUTCMonth() + 1).padStart(2, '0')}`,
      prevFromDay,
      prevToDay,
      prevFromIso: dayStartUtcIso(prevFromDay),
      prevToIso: dayEndUtcIso(prevToDay),
      yoyPeriodKey: `${y - 1}-${String(mo).padStart(2, '0')}`,
      yoyFromDay: fmtUtcDate(yoyFirst),
      yoyToDay: fmtUtcDate(yoyLast),
    };
  }

  if (type === 'quarterly') {
    const m = /^(\d{4})-Q([1-4])$/.exec(periodKey);
    if (!m) throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `季報期間格式錯誤(應為 YYYY-Q1~Q4):${periodKey}`);
    const y = Number(m[1]);
    const q = Number(m[2]);
    const startMo = (q - 1) * 3;
    const first = new Date(Date.UTC(y, startMo, 1));
    const last = new Date(Date.UTC(y, startMo + 3, 0));
    const prevY = q === 1 ? y - 1 : y;
    const prevQ = q === 1 ? 4 : q - 1;
    const prevStartMo = (prevQ - 1) * 3;
    const prevFirst = new Date(Date.UTC(prevY, prevStartMo, 1));
    const prevLast = new Date(Date.UTC(prevY, prevStartMo + 3, 0));
    const fromDay = fmtUtcDate(first);
    const toDay = fmtUtcDate(last);
    const prevFromDay = fmtUtcDate(prevFirst);
    const prevToDay = fmtUtcDate(prevLast);
    return {
      type,
      periodKey,
      fromDay,
      toDay,
      fromIso: dayStartUtcIso(fromDay),
      toIso: dayEndUtcIso(toDay),
      prevPeriodKey: `${prevY}-Q${prevQ}`,
      prevFromDay,
      prevToDay,
      prevFromIso: dayStartUtcIso(prevFromDay),
      prevToIso: dayEndUtcIso(prevToDay),
    };
  }

  if (type === 'yearly') {
    const m = /^(\d{4})$/.exec(periodKey);
    if (!m) throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `年報期間格式錯誤(應為 YYYY):${periodKey}`);
    const y = Number(m[1]);
    if (y < 2000 || y > 2100) throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `年報年份超出合理範圍:${periodKey}`);
    const fromDay = `${y}-01-01`;
    const toDay = `${y}-12-31`;
    const prevY = y - 1;
    const prevFromDay = `${prevY}-01-01`;
    const prevToDay = `${prevY}-12-31`;
    return {
      type,
      periodKey,
      fromDay,
      toDay,
      fromIso: dayStartUtcIso(fromDay),
      toIso: dayEndUtcIso(toDay),
      prevPeriodKey: String(prevY),
      prevFromDay,
      prevToDay,
      prevFromIso: dayStartUtcIso(prevFromDay),
      prevToIso: dayEndUtcIso(prevToDay),
    };
  }

  throw new AppError(400, 'NETOPS_REPORT_PERIOD_INVALID', `不支援的報告種類:${type}`);
}

/** 檢查該報告期間是否已經結束(台灣時間 today > toDay) */
export function isPeriodEnded(bounds: PeriodBounds, now = new Date()): boolean {
  const taipeiToday = new Date(now.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
  return bounds.toDay < taipeiToday;
}

/** 計算目前台灣時間「剛結束的上一期」periodKey(供 04:00 排程自動產生草稿使用) */
export function latestCompletedPeriodKey(type: ReportType, now = new Date()): string {
  const t = new Date(now.getTime() + TAIPEI_OFFSET_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const d = t.getUTCDate();
  if (type === 'weekly') {
    const prevWeekDay = new Date(Date.UTC(y, m, d - 7));
    return dateToIsoWeekKey(prevWeekDay);
  }
  if (type === 'monthly') {
    const prevMonth = new Date(Date.UTC(y, m - 1, 1));
    return `${prevMonth.getUTCFullYear()}-${String(prevMonth.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  if (type === 'yearly') {
    return String(y - 1);
  }
  const curQ = Math.floor(m / 3) + 1;
  const prevY = curQ === 1 ? y - 1 : y;
  const prevQ = curQ === 1 ? 4 : curQ - 1;
  return `${prevY}-Q${prevQ}`;
}
