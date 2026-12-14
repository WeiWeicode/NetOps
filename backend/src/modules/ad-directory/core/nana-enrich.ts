/**
 * AD 姓名 / 部門以 NaNa 補值(AO 驗收觀察;需求方 2026-12-11 決定):
 *   - 測試區 AD 的 department、title 534 位使用者全部空白,多數 displayName 就是帳號
 *   - AD 有值用 AD;AD 空白(或 displayName 等於帳號)且帳號是工號時,用 NaNa 姓名、主要部門補
 *   - 非工號帳號(服務帳號、administrator)維持 AD displayName
 *   - personSource 標示來源:'nana'(姓名或部門任一由 NaNa 補)/ 'ad'(AD 有姓名或部門)/ 未設定(都沒有)
 *   - NaNa 讀不到時原樣回傳,不影響頁面;日誌不印姓名、部門、工號(只印筆數與錯誤分類)
 * 只用在讀取路徑(清單、明細、VPN、權限盤點);同步寫入與異動比對(diff.ts)不經過這裡。
 */
import type { AdObjectRow } from '../../../infra/db/ad-directory.js';
import type { NanaPerson } from '../../ip-names/smartit.js';
import { EMPLOYEE_ID } from '../../ip-names/account.js';

export type AdPersonSource = 'ad' | 'nana';

/** 讀取時補值後的 AD 物件(AdObjectRow.personSource 不寫資料庫) */
export type EnrichedAdObjectRow = AdObjectRow;

export interface NanaPersonInfo {
  name: string;
  deptName: string;
}

export interface NanaPeopleLookup {
  /** 依工號查 NaNa(大寫工號 → 姓名部門);讀不到回空 Map,不丟錯 */
  lookup(employeeIds: readonly string[]): Promise<ReadonlyMap<string, NanaPersonInfo>>;
}

const blank = (v: string | null | undefined): boolean => !v || !v.trim();

function employeeIdOf(o: AdObjectRow): string | null {
  if (o.objectClass !== 'user') return null;
  const sam = (o.sam ?? '').trim().toUpperCase();
  return EMPLOYEE_ID.test(sam) ? sam : null;
}

/** 這個 AD 使用者是否需要 NaNa 補值(工號帳號,且部門空白或姓名空白 / 等於帳號) */
export function needsNanaFill(o: AdObjectRow): boolean {
  const emp = employeeIdOf(o);
  if (!emp) return false;
  const nameMissing = blank(o.displayName) || o.displayName!.trim().toUpperCase() === emp;
  return blank(o.department) || nameMissing;
}

/** 純函式:套用 NaNa 補值(回新物件,不改原物件) */
export function applyNanaFill(objects: readonly AdObjectRow[], people: ReadonlyMap<string, NanaPersonInfo>): EnrichedAdObjectRow[] {
  return objects.map((o) => {
    if (o.objectClass !== 'user') return o;
    const hasAd = !blank(o.displayName) || !blank(o.department);
    const emp = employeeIdOf(o);
    const p = emp && needsNanaFill(o) ? people.get(emp) : undefined;
    if (!p) return hasAd ? { ...o, personSource: 'ad' as const } : o;
    const nameMissing = blank(o.displayName) || o.displayName!.trim().toUpperCase() === emp;
    const fillName = nameMissing && !blank(p.name);
    const fillDept = blank(o.department) && !blank(p.deptName);
    if (!fillName && !fillDept) return hasAd ? { ...o, personSource: 'ad' as const } : o;
    return {
      ...o,
      displayName: fillName ? p.name.trim() : o.displayName,
      department: fillDept ? p.deptName.trim() : o.department,
      personSource: 'nana' as const,
    };
  });
}

/** NaNa 一人多個主要部門時取部門代號最小的(同 ip-names/smartit.ts multi-dept 規則) */
export function indexNanaPeople(people: readonly NanaPerson[]): Map<string, NanaPersonInfo & { deptCode: string }> {
  const out = new Map<string, NanaPersonInfo & { deptCode: string }>();
  for (const p of people) {
    const id = p.employeeId.trim().toUpperCase();
    if (!id) continue;
    const cur = out.get(id);
    if (!cur || p.deptCode.localeCompare(cur.deptCode) < 0) {
      out.set(id, { name: p.name, deptName: p.deptName, deptCode: p.deptCode });
    }
  }
  return out;
}

/**
 * NaNa 查詢快取:每個工號快取 ttlMs(預設 1 小時;查不到的工號也記下,避免重查);
 * 查詢失敗後 failCooldownMs(預設 5 分鐘)內不再連線,直接回已快取的部分。
 */
export function createNanaPeopleLookup(deps: {
  fetchPeople: (employeeIds: readonly string[]) => Promise<NanaPerson[]>;
  ttlMs?: number;
  failCooldownMs?: number;
  now?: () => number;
  log?: { warn(obj: unknown, msg: string): void };
}): NanaPeopleLookup {
  const ttlMs = deps.ttlMs ?? 3_600_000;
  const failCooldownMs = deps.failCooldownMs ?? 300_000;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { info: NanaPersonInfo | null; expiresAt: number }>();
  let failUntil = 0;
  /** 同時進來的請求共用同一次查詢(code-reviewer 建議 7:避免並行重複連線) */
  let inflight: Promise<void> | null = null;

  async function fill(missing: string[], t: number): Promise<void> {
    try {
      const idx = indexNanaPeople(await deps.fetchPeople(missing));
      for (const id of missing) {
        const p = idx.get(id);
        cache.set(id, { info: p ? { name: p.name, deptName: p.deptName } : null, expiresAt: t + ttlMs });
      }
    } catch (err) {
      failUntil = t + failCooldownMs;
      const reason = (err as { reason?: string })?.reason ?? (err as Error)?.name ?? 'unknown';
      deps.log?.warn({ reason, count: missing.length }, 'NaNa 人員讀取失敗,姓名部門維持 AD 原值');
    }
  }

  return {
    async lookup(employeeIds) {
      const ids = [...new Set(employeeIds.map((x) => x.trim().toUpperCase()).filter((x) => EMPLOYEE_ID.test(x)))];
      if (inflight) await inflight;
      const t = now();
      const missing = ids.filter((id) => {
        const c = cache.get(id);
        return !c || c.expiresAt <= t;
      });
      if (missing.length > 0 && t >= failUntil) {
        const run = fill(missing, t);
        inflight = run;
        try {
          await run;
        } finally {
          if (inflight === run) inflight = null;
        }
      }
      const out = new Map<string, NanaPersonInfo>();
      for (const id of ids) {
        const info = cache.get(id)?.info;
        if (info) out.set(id, info);
      }
      return out;
    },
  };
}

/** 對一批 AD 物件補值(讀不到 NaNa 時原樣回傳,只補 personSource = 'ad') */
export async function enrichWithNana(
  objects: readonly AdObjectRow[],
  lookup: NanaPeopleLookup | null | undefined,
): Promise<EnrichedAdObjectRow[]> {
  if (!lookup) return applyNanaFill(objects, new Map());
  const ids = objects.filter(needsNanaFill).map((o) => (o.sam ?? '').trim().toUpperCase());
  let people: ReadonlyMap<string, NanaPersonInfo> = new Map();
  if (ids.length > 0) {
    try {
      people = await lookup.lookup(ids);
    } catch {
      people = new Map();
    }
  }
  return applyNanaFill(objects, people);
}
