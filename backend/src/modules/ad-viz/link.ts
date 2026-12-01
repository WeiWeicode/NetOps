/**
 * AD 圖表的帳號 / IP ↔ IP 對照表連動(AV-2;docs/AD-VIZ-PLAN.md §5)。純函式,不依賴 Fastify 與 ClickHouse。
 *   - 帳號擁有者:AV-0 linkAccount(工號 → 對照表登記的列)
 *   - 來源持有者與關係:self 本人電腦 / other 他人電腦 / unlinked 對照表有這個 IP 但沒有工號 / unregistered 未登記 / unknown 帳號不是工號格式,不判斷
 * 姓名、部門是個資:只放在 API 回應(不寫日誌、不放快取鍵與網址)。
 */
import type { AccountLink, SourceRelation } from '../ip-names/account.js';
import { normalizeSourceIp } from '../ip-names/account.js';
import type { IpNameEntry } from '../ip-names/core.js';
import { AppError } from '../../errors.js';

/** 503:AD 圖表的 ClickHouse 無法使用(原因只寫日誌;代碼同 PA,訊息改成 AD;資安審查 L4) */
export const adUnavailable = (cause?: unknown) =>
  Object.assign(new AppError(503, 'NETOPS_CLICKHOUSE_UNAVAILABLE', 'AD 事件資料庫(ClickHouse)暫時無法使用,請稍後再試'), cause ? { cause } : {});

export interface AdLinker {
  linkAccount(account: string | null | undefined, sourceIp?: string | null): AccountLink;
  lookup(ip: string): IpNameEntry | undefined;
}

/** 對照表一列中給畫面的欄位(不含備註、修改人) */
export interface Holder {
  ip: string;
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  device: string;
  deviceType: string;
}

export interface Owner {
  employeeId: string;
  name: string;
  deptCode: string;
  department: string;
  /** 登記的電腦 / IP(SmartIT 最近回報的在前) */
  devices: { ip: string; device: string; deviceType: string; lastSeenAt: string | null }[];
}

export interface LinkedSource {
  ip: string;
  relation: SourceRelation;
  holder: Holder | null;
}

/** 帳號的連動欄位:正規化帳號、工號、擁有者、各來源 IP 的關係;relation = 第一個(最多次)來源的關係,沒有來源時 null */
export interface AccountInfo {
  account: string;
  employeeId: string | null;
  machine: boolean;
  owner: Owner | null;
  sources: LinkedSource[];
  relation: SourceRelation | null;
}

const holderOf = (e: Holder): Holder => ({
  ip: e.ip,
  employeeId: e.employeeId,
  name: e.name,
  deptCode: e.deptCode,
  department: e.department,
  device: e.device,
  deviceType: e.deviceType,
});

export function ownerView(link: AccountLink): Owner | null {
  const first = link.owner[0];
  if (!first) return null;
  return {
    employeeId: first.employeeId,
    name: first.name,
    deptCode: first.deptCode,
    department: first.department,
    devices: link.owner.map((e) => ({ ip: e.ip, device: e.device, deviceType: e.deviceType, lastSeenAt: e.lastSeenAt })),
  };
}

/** 帳號 + 來源 IP 清單(多的在前)→ 連動欄位 */
export function accountInfo(linker: AdLinker, account: string, ips: readonly string[]): AccountInfo {
  const base = linker.linkAccount(account);
  const sources = ips.map((ip) => {
    const l = linker.linkAccount(account, ip);
    return { ip: l.sourceIp ?? ip, relation: l.relation, holder: l.source ? holderOf(l.source) : null };
  });
  return { account: base.account, employeeId: base.employeeId, machine: base.machine, owner: ownerView(base), sources, relation: sources[0]?.relation ?? null };
}

/** 來源 IP 的持有者(不是 IPv4 或查不到為 null) */
export function holderOfIp(linker: AdLinker, raw: string): Holder | null {
  const ip = normalizeSourceIp(raw);
  const e = ip ? linker.lookup(ip) : undefined;
  return e ? holderOf(e) : null;
}

/** 部門彙總的分組(C8) */
export type DeptGroup = 'dept' | 'unregistered' | 'non-employee';

/** 帳號 → 部門分組:有登記 → 部門代號(沒有代號時用部門名稱);工號格式但對照表查不到 → 未登記;不是工號格式 → 非工號帳號 */
export function deptOf(info: Pick<AccountInfo, 'employeeId' | 'owner'>): { key: string; group: DeptGroup; deptCode: string; department: string } {
  if (info.owner) {
    const key = info.owner.deptCode || info.owner.department;
    if (key) return { key: `dept:${key}`, group: 'dept', deptCode: info.owner.deptCode, department: info.owner.department };
  }
  if (info.employeeId) return { key: 'unregistered', group: 'unregistered', deptCode: '', department: '' };
  return { key: 'non-employee', group: 'non-employee', deptCode: '', department: '' };
}

/** 24 小時內最多幾次(times 由舊到新,UTC 毫秒) */
export function max24h(times: readonly number[]): number {
  let best = 0;
  let i = 0;
  for (let j = 0; j < times.length; j++) {
    while (times[j]! - times[i]! >= 86_400_000) i++;
    best = Math.max(best, j - i + 1);
  }
  return best;
}

/** 反覆鎖定:24 小時內 ≥ 3 次(AD-VIZ-PLAN §3.1 C4) */
export const REPEATED_LOCKOUTS = 3;
