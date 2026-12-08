/**
 * Windows 更新合規判斷(SI-2;docs/SMARTIT-PLAN.md §5):純函式,不依賴 Fastify、store 與資料庫。
 *   - 每台電腦一個狀態(互斥,依序判斷):unknown(認不出 OS)→ eol(已過支援期限)→ expiring(N 天內到期)→ behind(超過 N 天沒裝 OS 更新)→ ok
 *   - 「最後 OS 更新」= max(SmartIT 已安裝更新清單 hotfix 中 product = Microsoft Windows 的 installon、Windows Update 安裝紀錄 hotfixlog 中成功的 OS 累積 / 安全性更新)
 *     只算作業系統的每月安全性 / 累積更新與功能更新,不含 .NET、Office、Defender、惡意軟體移除工具、Store
 *   - 其他旗標(不影響狀態):近 N 天 OS 更新失敗、Agent 逾 N 天未回報、完整盤點逾 N 天(組建可能比實際舊)、過期後仍在裝更新(可能已購 ESU)
 *   - 時間一律以台灣日期(YYYY-MM-DD)比較
 */
import { classifyOs, type OsInfo } from './lifecycle.js';

export type UpdateCategory = 'os-feature' | 'os-quality' | 'dotnet' | 'office' | 'defender' | 'msrt' | 'store' | 'other';
export type WinUpdateStatus = 'unknown' | 'eol' | 'expiring' | 'behind' | 'ok';

export interface WinUpdateRules {
  /** 超過幾天沒裝 OS 更新算落後(預設 45) */
  behindDays: number;
  /** 幾天內到期算即將停止支援(預設 180) */
  expiringDays: number;
  /** Agent 幾天未回報、盤點幾天未更新算過久(預設 30) */
  staleDays: number;
  /** 失敗紀錄看最近幾天(預設 30) */
  failedDays: number;
}

export const DEFAULT_RULES: WinUpdateRules = { behindDays: 45, expiringDays: 180, staleDays: 30, failedDays: 30 };

/** hotfixlog 一列(Windows Update 安裝紀錄) */
export interface UpdateLogRow {
  /** SmartIT 的分類:0 功能更新、1 一般更新(含 OS 累積更新、.NET、Office)、2 Store、3 Defender、4 惡意軟體移除工具 */
  type: number | null;
  result: string | null;
  title: string | null;
  /** YYYY/MM/DD HH:mm:ss(電腦本地時間) */
  installDate: string | null;
}

/** 依 SmartIT 的 type 與標題分類 */
export function categorize(type: number | null, title: string | null): UpdateCategory {
  const t = String(title ?? '');
  if (type === 0) return 'os-feature';
  if (type === 2) return 'store';
  if (type === 3 || /defender|安全情報|安全智能/i.test(t)) return 'defender';
  if (type === 4 || /KB890830|惡意軟體移除|恶意软件/i.test(t)) return 'msrt';
  if (/\.NET/i.test(t)) return 'dotnet';
  if (/office|outlook|excel|word|access|onedrive|infopath|visio|project|skype|powerpoint|publisher|onenote/i.test(t)) return 'office';
  if (/累積更新|累积更新|cumulative update|安全性修補程式|安全性更新|security update|security monthly quality/i.test(t) && !/office|\.NET/i.test(t)) return 'os-quality';
  if (/windows/i.test(t) && /(KB\d{6,})/i.test(t)) return 'os-quality';
  return 'other';
}

const isOsCategory = (c: UpdateCategory) => c === 'os-feature' || c === 'os-quality';

/** "2026/11/25 00:11:12" / "20261125" → "2026-11-25";格式不對回 null */
export function toDay(v: string | null | undefined): string | null {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(s);
  if (!m) m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1990 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const day = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // 2026-02-31 之類會被 Date 進位,轉回來不同就不合法
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day ? day : null;
}

/** SmartIT yyyyMMddHHmmss(台灣時間)→ ISO 8601 +08:00;格式不對回 null */
export function stampToIso(v: string | null | undefined): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(v ?? '').trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

const DAY_MS = 86_400_000;
/** 兩個 YYYY-MM-DD 相差幾天(b - a) */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** 毫秒時間 → 台灣日期 */
export function taipeiDay(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

/** ISO 時間字串或毫秒 → 台灣時間 ISO 8601(+08:00,精確到秒,與 Agent / 盤點時間一致;F6) */
export function toTaipeiIso(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  return `${new Date(ms + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;
}

/**
 * 失敗更新排行分組標題(F2):
 *   - Defender 定義檔去掉版本號(例「(版本 1.463.531.0)」「(Version 1.463.531.0)」「(Definition 1.295.100.0)」)合併為一列
 *   - 其他分類維持原標題;不影響指標卡 osFailedPcs 口徑
 */
export function normalizeFailedTitle(title: string, category: UpdateCategory): string {
  const trimmed = title.trim();
  if (category !== 'defender') return trimmed;
  const stripped = trimmed
    .replace(/\s*[（(]\s*(?:版本|Version|Definition|Build)\s*[\d.]+\s*[)）]/gi, '')
    .replace(/\s+v?\d+\.\d+\.\d+(?:\.\d+)?$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return stripped || trimmed;
}

export interface WinUpdateFacts {
  /** hotfix 清單中 Microsoft Windows 最近一筆安裝日(YYYYMMDD 或其他格式) */
  lastHotfixDay: string | null;
  /** 安裝紀錄(只需要近期與 OS 類;可以是全部) */
  logs: UpdateLogRow[];
}

export interface WinUpdateEval {
  os: OsInfo;
  status: WinUpdateStatus;
  /** 最後一次 OS 更新(YYYY-MM-DD);沒有紀錄時 null */
  lastOsUpdate: string | null;
  /** 距最後 OS 更新幾天 */
  daysSinceUpdate: number | null;
  /** 距支援期限幾天(負數 = 已過期) */
  daysToEnd: number | null;
  /** 近 failedDays 天 OS 更新失敗次數(後來同一標題成功過的不算) */
  osFailed: number;
  /** 近 failedDays 天各類失敗次數(不含已成功補裝的) */
  failedByCategory: Partial<Record<UpdateCategory, number>>;
  /** 近期失敗的 OS 更新標題(最多 5 筆,新到舊) */
  failedTitles: string[];
  /** 過期後仍在 behindDays 內裝到 OS 更新(可能已購 ESU) */
  esuLikely: boolean;
}

/** 評估一台電腦 */
export function evaluate(
  input: { os: string | null; displayVersion: string | null; build: string | null },
  facts: WinUpdateFacts,
  today: string,
  rules: WinUpdateRules = DEFAULT_RULES,
): WinUpdateEval {
  const os = classifyOs(input.os, input.displayVersion, input.build);

  // 電腦時鐘錯誤時 installon 可能在未來,不採用
  const hotfixDay = toDay(facts.lastHotfixDay);
  let lastOsUpdate = hotfixDay && hotfixDay <= today ? hotfixDay : null;
  const failedFrom = taipeiDay(Date.parse(`${today}T00:00:00Z`) - rules.failedDays * DAY_MS);
  const succeededTitles = new Set<string>();
  const failed: { title: string; day: string; cat: UpdateCategory }[] = [];
  for (const r of facts.logs) {
    const day = toDay(r.installDate);
    if (!day) continue;
    const cat = categorize(r.type, r.title);
    const result = String(r.result ?? '').toLowerCase();
    const title = String(r.title ?? '').trim();
    if (result === 'succeeded') {
      succeededTitles.add(title);
      if (isOsCategory(cat) && day <= today && (!lastOsUpdate || day > lastOsUpdate)) lastOsUpdate = day;
    } else if (result === 'failed' && day >= failedFrom && day <= today) {
      failed.push({ title, day, cat });
    }
  }
  // 失敗後又成功裝上的同一個更新不算失敗
  const stillFailed = failed.filter((f) => !succeededTitles.has(f.title));
  const failedByCategory: Partial<Record<UpdateCategory, number>> = {};
  for (const f of stillFailed) failedByCategory[f.cat] = (failedByCategory[f.cat] ?? 0) + 1;
  const osFailedList = stillFailed.filter((f) => isOsCategory(f.cat)).sort((a, b) => (a.day < b.day ? 1 : -1));
  const failedTitles = [...new Set(osFailedList.map((f) => f.title))].slice(0, 5);

  const daysSinceUpdate = lastOsUpdate ? daysBetween(lastOsUpdate, today) : null;
  const daysToEnd = os.supportEnd ? daysBetween(today, os.supportEnd) : null;
  const behind = daysSinceUpdate === null || daysSinceUpdate > rules.behindDays;

  let status: WinUpdateStatus;
  if (os.family === 'unknown' || daysToEnd === null) status = 'unknown';
  else if (daysToEnd < 0) status = 'eol';
  else if (daysToEnd <= rules.expiringDays) status = 'expiring';
  else if (behind) status = 'behind';
  else status = 'ok';

  const esuLikely = status === 'eol' && os.supportEnd !== null && lastOsUpdate !== null && lastOsUpdate > os.supportEnd && !behind;

  return { os, status, lastOsUpdate, daysSinceUpdate, daysToEnd, osFailed: osFailedList.length, failedByCategory, failedTitles, esuLikely };
}
