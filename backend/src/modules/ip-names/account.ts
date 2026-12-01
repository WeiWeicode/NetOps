/**
 * AD 帳號 ↔ IP 對照表連動(AD-VIZ-PLAN §5;AV-0 只做純函式,AV-2 的 AD 圖表 API 才接上):
 *   1. AD 帳號正規化:去網域前綴(GSMC\)與 @網域 後綴、轉大寫 → 工號
 *   2. 用工號查對照表 → 帳號擁有者(一人可多筆;SmartIT 最近回報的排前面,R6)
 *   3. 用來源 IP 查對照表 → 來源持有者
 *   4. 比較:本人電腦 / 他人電腦 / 未登記
 * 電腦帳號(結尾 $)與不是工號格式的帳號(服務帳號、administrator)回「查不到」,不猜。
 * 不依賴 Fastify 與 store;姓名、部門、工號是個資,這裡不寫日誌。
 */
import type { IpNameEntry, IpNameIndex } from './core.js';

/** 工號格式:1–2 個英文字母 + 6 位數字(例 S101027;兼職其他公司為兩個字母,例 GV112001;AD 帳號 = 工號;需求方 2026-12-01) */
export const EMPLOYEE_ID = /^[A-Z]{1,2}\d{6}$/;

export interface AdAccount {
  /** 正規化後的帳號(大寫、去網域);空字串表示輸入是空的 */
  account: string;
  /** 符合工號格式時的工號;電腦帳號或其他格式為 null */
  employeeId: string | null;
  /** 電腦帳號(結尾 $) */
  machine: boolean;
}

/** AD 帳號正規化:`GSMC\s101027`、`s101027@gsmc.com.tw`、` S101027 ` → `S101027` */
export function normalizeAdAccount(raw: string | null | undefined): AdAccount {
  let s = String(raw ?? '').trim();
  const slash = s.lastIndexOf('\\');
  if (slash >= 0) s = s.slice(slash + 1);
  const at = s.indexOf('@');
  if (at >= 0) s = s.slice(0, at);
  const account = s.trim().toUpperCase();
  const machine = account.endsWith('$');
  return { account, employeeId: !machine && EMPLOYEE_ID.test(account) ? account : null, machine };
}

export interface EmployeeIndex {
  /** 工號 → 對照表中登記這個工號的列(最近回報的在前;沒有回報時間的依對照表儲存順序在後) */
  entriesOf(employeeId: string): IpNameEntry[];
  /** 有登記工號的人數 */
  size: number;
}

/** 工號索引(一人可多筆:多台電腦或多個 IP) */
export function buildEmployeeIndex(entries: IpNameEntry[]): EmployeeIndex {
  const map = new Map<string, IpNameEntry[]>();
  for (const e of entries) {
    if (!e.employeeId) continue;
    const list = map.get(e.employeeId);
    if (list) list.push(e);
    else map.set(e.employeeId, [e]);
  }
  const seen = (e: IpNameEntry) => (e.lastSeenAt ? Date.parse(e.lastSeenAt) || 0 : 0);
  for (const list of map.values()) list.sort((a, b) => seen(b) - seen(a));
  return {
    entriesOf: (id) => map.get(id.toUpperCase()) ?? [],
    size: map.size,
  };
}

/**
 * 來源 IP 和帳號的關係:
 *   - self:來源 IP 對到的列登記的就是這個工號(本人電腦)
 *   - other:對到的列登記了別人的工號(他人電腦)
 *   - unlinked:對照表有這個 IP / 網段,但那一列沒有工號(網段、伺服器、印表機,或還沒補工號的舊資料)
 *   - unregistered:對照表查不到這個 IP(未登記)
 *   - unknown:帳號不是工號格式或是電腦帳號,不判斷
 */
export type SourceRelation = 'self' | 'other' | 'unlinked' | 'unregistered' | 'unknown';

/** 列中給畫面 / AI 的欄位(不含備註、修改人) */
export interface LinkedEntry {
  ip: string;
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  device: string;
  deviceType: string;
  lastSeenAt: string | null;
}

export interface AccountLink {
  account: string;
  employeeId: string | null;
  machine: boolean;
  /** 帳號擁有者登記的列(查不到為空陣列) */
  owner: LinkedEntry[];
  /** 來源 IP(正規化後;沒有或不是 IPv4 為 null) */
  sourceIp: string | null;
  /** 來源 IP 對到的列 */
  source: LinkedEntry | null;
  relation: SourceRelation;
}

export const linkedOf = (e: IpNameEntry): LinkedEntry => ({
  ip: e.ip,
  employeeId: e.employeeId,
  name: e.name,
  deptCode: e.deptCode,
  department: e.department,
  device: e.device,
  deviceType: e.deviceType,
  lastSeenAt: e.lastSeenAt,
});

/** 來源 IP 正規化:去空白與 IPv4-mapped 前綴(`::ffff:10.1.2.3`,AD 事件常見);不是 IPv4 回 null */
export function normalizeSourceIp(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim().replace(/^::ffff:/i, '');
  return /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(s) ? s : null;
}

/** 帳號 + 來源 IP → 擁有者、來源持有者與關係 */
export function linkAccount(ipIndex: Pick<IpNameIndex, 'lookup'>, empIndex: EmployeeIndex, rawAccount: string | null | undefined, rawIp?: string | null): AccountLink {
  const acc = normalizeAdAccount(rawAccount);
  const sourceIp = normalizeSourceIp(rawIp);
  const hit = sourceIp ? ipIndex.lookup(sourceIp) : undefined;
  const owner = acc.employeeId ? empIndex.entriesOf(acc.employeeId).map(linkedOf) : [];
  let relation: SourceRelation;
  if (!acc.employeeId) relation = 'unknown';
  else if (!hit) relation = 'unregistered';
  else if (!hit.employeeId) relation = 'unlinked';
  else relation = hit.employeeId === acc.employeeId ? 'self' : 'other';
  return { ...acc, owner, sourceIp, source: hit ? linkedOf(hit) : null, relation };
}
