/**
 * SmartIT / NaNa → IP 對照表比對(AV-1;AD-VIZ-PLAN §4.2,需求方 Q2、Q3、Q5):純函式,不依賴 Fastify、store 與資料庫。
 *   - SmartIT 一列 = 電腦名稱、UserID、IP、最後回報時間(audit_date,台灣時間 yyyyMMddHHmmss);isdelete 非 0 的列不用
 *   - 同一 IP 多列取最後回報的一筆;UserID 不同時列警告
 *   - UserID 不是工號格式(EMPLOYEE_ID):列警告,另列「可選的提議」(optional;只寫電腦名稱,工號 / 姓名 / 部門不寫),
 *     預設不勾,網管勾選才寫入(需求方 2026-12-02 AC-09「兩種都可勾選匯入」)
 *   - NaNa 查不到的人:只列警告,不提議
 *   - 新 IP → added;IP 相同、內容不同 → changed(原本 → 新值);相同 → unchanged;對照表有、SmartIT 沒有的**不動**(不刪除)
 *   - 內容相同、只有回報時間較新 → touched:直接更新 lastSeenAt,不需確認、不改其他欄位(需求方 2026-12-01「自動更新時間」)
 *   - 只產生「提議」,寫入要網管確認(Q5);人工建立(source=manual)的列會被覆蓋時列警告(R5 鎖定開關待決)
 * 姓名、部門、工號是個資:警告訊息不含姓名與部門;這裡不寫日誌。
 */
import { normalizeAdAccount } from './account.js';
import { parseIp, type IpNameEntry, type IpNameValue } from './core.js';

/** SmartIT dbo.smartit 讀出的一列(只取需要的欄位) */
export interface SmartItRow {
  computername: string | null;
  userid: string | null;
  ip: string | null;
  /** yyyyMMddHHmmss(台灣時間) */
  auditDate: string | null;
  /** 0 / '0' / '' / null = 有效;其他值 = 已刪除 */
  isdelete: string | number | boolean | null;
}

/** NaNa 的人員與主要部門(一人有多個主要部門時會有多列) */
export interface NanaPerson {
  /** 工號 */
  employeeId: string;
  name: string;
  deptCode: string;
  deptName: string;
}

export type SmartItWarningKind =
  /** UserID 不是工號格式(本機或共用帳號) */
  | 'not-employee'
  /** 工號在 NaNa 查不到 */
  | 'not-in-nana'
  /** NaNa 有多個主要部門(取部門代號最小的) */
  | 'multi-dept'
  /** 同一 IP 有多列、UserID 不同(取最後回報的) */
  | 'ip-conflict'
  /** 會覆蓋人工建立的列 */
  | 'overwrite-manual'
  /** IP 不是合法 IPv4,略過 */
  | 'invalid-ip'
  /** 回報時間格式不對,略過 */
  | 'invalid-time';

export interface SmartItWarning {
  kind: SmartItWarningKind;
  /** 相關的 IP(沒有時為 '') */
  ip: string;
  /** SmartIT 的 UserID(正規化成大寫;沒有時為 '') */
  account: string;
  message: string;
}

export interface SmartItChange {
  before: IpNameEntry;
  after: IpNameEntry;
  /** 有改變的欄位 */
  fields: (keyof IpNameValue)[];
}

/**
 * 可選的提議(AC-09):UserID 不是工號格式(SYSTEM、本機或共用帳號)的列,只寫電腦名稱與 IP。
 *   新 IP:工號、姓名、部門代號、部門留白(AD 連動顯示「未登記工號」),來源 smartit;對照表已有的 IP:只改電腦名稱與最後回報時間,
 *   其他欄位與來源不動(人工建立的列仍是 manual,code review #4)
 *   同一 IP 多個使用者時同樣取最後回報的一筆(另有 ip-conflict 警告)
 */
export interface SmartItOptional {
  ip: string;
  /** SmartIT 的 UserID(正規化成大寫) */
  account: string;
  kind: 'not-employee';
  /** 對照表原本的列;新 IP 為 null */
  before: IpNameEntry | null;
  after: IpNameEntry;
  /** 有改變的欄位(新 IP 為 ['device']) */
  fields: (keyof IpNameValue)[];
}

/** 內容相同、只更新最後回報時間的列 */
export interface SmartItTouch {
  ip: string;
  lastSeenAt: string;
}

export interface SmartItDiff {
  added: IpNameEntry[];
  changed: SmartItChange[];
  /** 內容相同的列數(含 touched) */
  unchanged: number;
  /** 內容相同、回報時間比對照表新:直接更新 lastSeenAt(不進待確認) */
  touched: SmartItTouch[];
  warnings: SmartItWarning[];
  /** 可選的提議(預設不寫入,AC-09) */
  optional: SmartItOptional[];
  /** rows:讀到的列;live:扣掉已刪除;ips:有效且不重複的 IP;proposed:added + changed(不含 optional) */
  stats: { rows: number; live: number; ips: number; proposed: number };
}

/** 比對的欄位(設備類型、備註 SmartIT 沒有,保留原值) */
const COMPARE_KEYS = ['employeeId', 'name', 'deptCode', 'department', 'device'] as const satisfies readonly (keyof IpNameValue)[];

const LIMIT = { name: 50, department: 50, device: 100, deptCode: 20 } as const;
const cut = (v: string | null | undefined, max: number) =>
  String(v ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, max);

/** 回報時間 at 是否比對照表的 lastSeenAt 新(原值沒有或無法解析時視為較新) */
export function isNewerSeen(at: string, old: string | null | undefined): boolean {
  const o = old ? Date.parse(old) : NaN;
  return Number.isNaN(o) || Date.parse(at) > o;
}

/** isdelete:NULL / '' / 0 / '0' / false 為有效列 */
export function isLive(v: SmartItRow['isdelete']): boolean {
  if (v === null || v === undefined || v === false) return true;
  const s = String(v).trim();
  return s === '' || s === '0';
}

/** audit_date(yyyyMMddHHmmss,台灣時間)→ ISO 8601 +08:00;格式不對回 null */
export function auditToIso(v: string | null): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`;
  const t = Date.parse(iso);
  // 2026-02-30 之類會被 Date 進位,轉回來比對才算合法
  if (Number.isNaN(t) || new Date(t + 8 * 3600_000).toISOString().slice(0, 19) !== iso.slice(0, 19)) return null;
  return iso;
}

/** NaNa 人員 → 工號索引;多個主要部門取部門代號最小的(固定結果)並列警告 */
export function indexPeople(people: NanaPerson[]): { byId: Map<string, NanaPerson>; multi: Set<string> } {
  const groups = new Map<string, NanaPerson[]>();
  for (const p of people) {
    const id = String(p.employeeId ?? '').trim().toUpperCase();
    if (!id) continue;
    const list = groups.get(id);
    if (list) list.push(p);
    else groups.set(id, [p]);
  }
  const byId = new Map<string, NanaPerson>();
  const multi = new Set<string>();
  for (const [id, list] of groups) {
    const sorted = list.slice().sort((a, b) => String(a.deptCode ?? '').localeCompare(String(b.deptCode ?? '')));
    if (new Set(sorted.map((p) => p.deptCode)).size > 1) multi.add(id);
    byId.set(id, { ...sorted[0]!, employeeId: id });
  }
  return { byId, multi };
}

/**
 * 比對 SmartIT(+ NaNa)與目前的對照表。stamp:新增列的 id、修改時間與修改人(確認時會再蓋一次)
 */
export function compareSmartIt(
  current: IpNameEntry[],
  rows: SmartItRow[],
  people: NanaPerson[],
  stamp: { at: string; by: string; newId: () => string },
): SmartItDiff {
  const warnings: SmartItWarning[] = [];
  const warn = (kind: SmartItWarningKind, ip: string, account: string, message: string) => warnings.push({ kind, ip, account, message });
  const live = rows.filter((r) => isLive(r.isdelete));

  // 每個 IP 取最後回報的一列;不同 UserID 列警告
  const byIp = new Map<string, { row: SmartItRow; at: string; accounts: Set<string> }>();
  for (const r of live) {
    const p = parseIp(String(r.ip ?? ''));
    const account = normalizeAdAccount(r.userid).account;
    if (!p || p.bits !== 32) {
      warn('invalid-ip', String(r.ip ?? '').slice(0, 64), account, 'IP 不是合法的 IPv4,略過');
      continue;
    }
    const at = auditToIso(r.auditDate);
    if (!at) {
      warn('invalid-time', p.key, account, '回報時間格式不對,略過');
      continue;
    }
    const prev = byIp.get(p.key);
    if (!prev) {
      byIp.set(p.key, { row: r, at, accounts: new Set([account]) });
      continue;
    }
    prev.accounts.add(account);
    if (at > prev.at) Object.assign(prev, { row: r, at });
  }

  const { byId, multi } = indexPeople(people);
  const cur = new Map(current.map((e) => [e.ip, e]));
  const added: IpNameEntry[] = [];
  const changed: SmartItChange[] = [];
  const touched: SmartItTouch[] = [];
  const optional: SmartItOptional[] = [];
  let unchanged = 0;
  const multiWarned = new Set<string>();

  for (const [ip, { row, at, accounts }] of [...byIp].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const acc = normalizeAdAccount(row.userid);
    if (accounts.size > 1) warn('ip-conflict', ip, acc.account, `同一個 IP 有 ${accounts.size} 個不同的使用者回報,取最後回報的一筆`);
    if (!acc.employeeId) {
      const device = cut(row.computername, LIMIT.device);
      const old = cur.get(ip);
      // 沒有電腦名稱可寫、或電腦名稱和對照表相同時,沒有可選的提議
      if (!device || old?.device === device) {
        warn('not-employee', ip, acc.account, 'UserID 不是工號格式(本機或共用帳號),沒有可寫入的電腦名稱,不提議');
        continue;
      }
      warn('not-employee', ip, acc.account, 'UserID 不是工號格式(本機或共用帳號);可勾選只寫入電腦名稱,工號、姓名、部門不寫');
      if (old?.source === 'manual') warn('overwrite-manual', ip, acc.account, '勾選後會改人工建立的對照的電腦名稱');
      const after: IpNameEntry = old
        ? { ...old, device, lastSeenAt: isNewerSeen(at, old.lastSeenAt) ? at : old.lastSeenAt, updatedAt: stamp.at, updatedBy: stamp.by }
        : { ip, employeeId: '', name: '', deptCode: '', department: '', device, deviceType: '', note: '', id: stamp.newId(), source: 'smartit', lastSeenAt: at, updatedAt: stamp.at, updatedBy: stamp.by };
      optional.push({ ip, account: acc.account, kind: 'not-employee', before: old ?? null, after, fields: ['device'] });
      continue;
    }
    const person = byId.get(acc.employeeId);
    if (!person) {
      warn('not-in-nana', ip, acc.account, '工號在 NaNa 查不到,不提議');
      continue;
    }
    if (multi.has(acc.employeeId) && !multiWarned.has(acc.employeeId)) {
      multiWarned.add(acc.employeeId);
      warn('multi-dept', ip, acc.account, 'NaNa 有多個主要部門,取部門代號最小的');
    }
    const value = {
      employeeId: acc.employeeId,
      name: cut(person.name, LIMIT.name),
      deptCode: cut(person.deptCode, LIMIT.deptCode),
      department: cut(person.deptName, LIMIT.department),
      device: cut(row.computername, LIMIT.device),
    };
    const old = cur.get(ip);
    if (!old) {
      added.push({ ip, ...value, deviceType: '', note: '', id: stamp.newId(), source: 'smartit', lastSeenAt: at, updatedAt: stamp.at, updatedBy: stamp.by });
      continue;
    }
    const fields = COMPARE_KEYS.filter((k) => old[k] !== value[k]);
    // 內容相同:只有回報時間較新時直接更新 lastSeenAt(不需確認,需求方 2026-12-01);內容不同的寫入要經確認(Q5)
    if (!fields.length) {
      unchanged++;
      if (isNewerSeen(at, old.lastSeenAt)) touched.push({ ip, lastSeenAt: at });
      continue;
    }
    if (old.source === 'manual') warn('overwrite-manual', ip, acc.account, '會覆蓋人工建立的對照');
    // 回報時間不倒退(code-reviewer #6)
    changed.push({ before: old, after: { ...old, ...value, source: 'smartit', lastSeenAt: isNewerSeen(at, old.lastSeenAt) ? at : old.lastSeenAt, updatedAt: stamp.at, updatedBy: stamp.by }, fields });
  }
  return { added, changed, unchanged, touched, warnings, optional, stats: { rows: rows.length, live: live.length, ips: byIp.size, proposed: added.length + changed.length } };
}
