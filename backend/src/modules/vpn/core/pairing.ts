/**
 * VPN 連線紀錄配對(VP-2;docs/VPN-REPORT-PLAN.md §3,依 VP-0 報告 docs/test-reports/2026-12-09-vpn-vp0.md §3 定稿)。純函式,不依賴資料庫。
 *
 * 規則:
 *   1. 一組 = 正規化帳號 + 主機名稱(account + machine);同一人兩台電腦各算一筆。帳號空白的事件不配對。
 *   2. 登入:gateway-register / login / success。登出:gateway-logout / logout / success,依 description 分類:
 *        client logout → logout;user session expired → expired(PA 逾時登出,時數照計);remove previous login → relogin
 *        (其他或空白的登出說明 → logout)
 *   3. 登出前同一組又登入 → 前一段 relogin,結束時間 = 下一次登入時間。
 *   4. 登入後 24 小時內沒有登出或重新登入 → unknown(結束時間與時長為空,不計入統計,Q4);
 *      資料還不到 24 小時、仍未結束 → open(隔天日結再算)。
 *   5. 失敗事件(status ≠ success)不配對(另外統計)。
 *   6. 同一秒的事件排序:remove previous login 的登出 → 登入 → 其他事件 → 其他登出(PA 重連時同一秒先送登出再送登入,VP-0 §2.3);
 *      其餘欄位再排序,結果與輸入順序無關(重算同一天結果相同)。
 *   7. 跨日:連線紀錄保留完整起迄;每日統計用 splitByDay 依實際在線時間切到各天(台灣日期)。
 */

/** 配對規則版本:規則改了要加 1,已定稿的日子會重算(保留期限內) */
export const PAIR_VERSION = 1;
/** 登入後多久沒有登出算 unknown(企劃 §3 第 3 點) */
export const MAX_OPEN_MS = 24 * 3_600_000;

export type EndReason = 'logout' | 'expired' | 'relogin' | 'unknown' | 'open';

/** ClickHouse pa_globalprotect 的一筆(只需要成功事件) */
export interface GpEvent {
  /** event_time(UTC 毫秒) */
  time: number;
  /** 正規化帳號 */
  account: string;
  accountRaw: string;
  machine: string;
  eventId: string;
  stage: string;
  status: string;
  description: string;
  /** 已去掉 ::ffff:;空值為 '' */
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
}

export interface VpnSession {
  account: string;
  accountRaw: string;
  machine: string;
  loginAt: number;
  /** unknown、open 為 null */
  logoutAt: number | null;
  /** 秒;unknown、open 為 null */
  durationSec: number | null;
  endReason: EndReason;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
}

const isLogin = (e: GpEvent) => e.status === 'success' && e.stage === 'login' && e.eventId === 'gateway-register';
const isLogout = (e: GpEvent) => e.status === 'success' && e.stage === 'logout' && e.eventId === 'gateway-logout';
const RELOGIN_DESC = 'remove previous login';

/** 登出的 description → 結束原因 */
export function logoutReason(description: string): Exclude<EndReason, 'unknown' | 'open'> {
  const d = description.trim().toLowerCase();
  if (d === 'user session expired') return 'expired';
  if (d === RELOGIN_DESC) return 'relogin';
  return 'logout';
}

/** 同一秒的排序(規則 6) */
function rank(e: GpEvent): number {
  if (isLogout(e) && e.description.trim().toLowerCase() === RELOGIN_DESC) return 0;
  if (isLogin(e)) return 1;
  if (isLogout(e)) return 3;
  return 2;
}

const cmpText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function compareEvents(a: GpEvent, b: GpEvent): number {
  return (
    a.time - b.time ||
    rank(a) - rank(b) ||
    cmpText(a.eventId, b.eventId) ||
    cmpText(a.description, b.description) ||
    cmpText(a.publicIp, b.publicIp) ||
    cmpText(a.privateIp, b.privateIp) ||
    cmpText(a.accountRaw, b.accountRaw)
  );
}

/** 有效的內網 IP(gateway-register 的 private IP 是 0.0.0.0,真正配到的在之後的事件) */
const validIp = (ip: string) => ip !== '' && ip !== '0.0.0.0' && ip !== '::';

/**
 * 配對。events 可以是任何順序、可以含失敗事件與其他帳號;until 是資料涵蓋到的時間(UTC 毫秒,不含),用來判斷 unknown / open。
 * 回傳依登入時間排序(同時間依帳號、主機)。
 */
export function pairSessions(events: readonly GpEvent[], opts: { until: number; maxOpenMs?: number }): VpnSession[] {
  const maxOpen = opts.maxOpenMs ?? MAX_OPEN_MS;
  const groups = new Map<string, GpEvent[]>();
  for (const e of events) {
    if (e.status !== 'success' || !e.account) continue;
    const k = JSON.stringify([e.account, e.machine]);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(e);
  }

  const out: VpnSession[] = [];
  for (const g of groups.values()) {
    g.sort(compareEvents);
    let open: VpnSession | null = null;
    const close = (s: VpnSession, end: number | null, reason: EndReason) => {
      s.endReason = reason;
      if (end !== null) {
        s.logoutAt = end;
        s.durationSec = Math.max(0, Math.round((end - s.loginAt) / 1000));
      }
      out.push(s);
    };
    for (const e of g) {
      // 超過 24 小時還沒結束:先記為 unknown,這筆事件不屬於它
      if (open && e.time - open.loginAt > maxOpen) {
        close(open, null, 'unknown');
        open = null;
      }
      if (isLogin(e)) {
        if (open) close(open, e.time, 'relogin');
        open = {
          account: e.account,
          accountRaw: e.accountRaw,
          machine: e.machine,
          loginAt: e.time,
          logoutAt: null,
          durationSec: null,
          endReason: 'open',
          publicIp: e.publicIp,
          privateIp: validIp(e.privateIp) ? e.privateIp : '',
          region: e.region,
          clientVer: e.clientVer,
          os: e.os,
        };
        continue;
      }
      if (!open) continue; // 登入在讀取範圍之前(屬於前一天的連線)或沒有登入的事件
      if (!open.privateIp && validIp(e.privateIp)) open.privateIp = e.privateIp;
      if (isLogout(e)) {
        close(open, e.time, logoutReason(e.description));
        open = null;
      }
    }
    if (open) close(open, null, opts.until - open.loginAt > maxOpen ? 'unknown' : 'open');
  }
  return out.sort((a, b) => a.loginAt - b.loginAt || cmpText(a.account, b.account) || cmpText(a.machine, b.machine));
}

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
/** UTC 毫秒 → 台灣日期 YYYY-MM-DD */
export const taipeiDay = (ms: number): string => new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
/** 台灣日期 YYYY-MM-DD → 當天 00:00(UTC 毫秒) */
export const taipeiDayStart = (day: string): number => Date.parse(`${day}T00:00:00.000Z`) - TAIPEI_OFFSET_MS;

/**
 * 跨日切分(規則 7):一次連線的在線秒數依台灣日期切到各天,例 23:00–01:00 → 前一天 3600、當天 3600。
 * 沒有結束時間(unknown、open)回空陣列(不計入統計)。
 */
export function splitByDay(loginAt: number, logoutAt: number | null): { day: string; seconds: number }[] {
  if (logoutAt === null || logoutAt <= loginAt) return [];
  const out: { day: string; seconds: number }[] = [];
  let t = loginAt;
  while (t < logoutAt) {
    const day = taipeiDay(t);
    const next = Math.min(taipeiDayStart(day) + DAY_MS, logoutAt);
    out.push({ day, seconds: Math.round((next - t) / 1000) });
    t = next;
  }
  return out;
}
