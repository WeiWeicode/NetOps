/**
 * VPN 連線紀錄日結(VP-2;docs/VPN-REPORT-PLAN.md §3、§4 選項 A ②、§8)。netops-api 內的排程(單一容器,AGENT §7.3):
 *   - 每小時整點檢查一次(catchUp);台灣時間 03:00 起才算前一天(RP 每日統計 03:30 之前,rollupDay 才讀得到前一天的連線紀錄)
 *   - 一天 D 的連線 = 登入時間在 D 的連線。讀 ClickHouse [D 00:00, min(D+1 00:00 + 24 小時, 現在)) 的成功事件配對(pairing.ts),
 *     同一交易刪除 D 的舊紀錄再寫入(冪等:重算同一天結果相同)
 *   - 還有 open(未滿 24 小時的未結束連線),或離 D 結束還不到 FINAL_AFTER_MS(32 小時,等 FTP 補漏補上漏收的事件)→ partial,之後每小時重算;
 *     第一天上線時 ClickHouse 最早資料在 D 中間,D 以不完整資料定稿(上線前的歷史本來就不保存,Q10)
 *     否則 final,不再重算(除非配對規則版本 PAIR_VERSION 變了)
 *   - 失敗 → failed,3 小時後重試(新的日子先算);中斷(服務重啟)時那一天不是 final,下一次自動續跑 = 可中斷續跑的回補
 *   - 只處理 ClickHouse 保留期限內的日子(TTL 刪掉一部分的日子重算會少算);早於表內最早資料的日子不處理
 *   - 每天刪除超過保留年限(keepDays,預設 1096 天 ≈ 3 年,Q2)的連線紀錄
 */
import type { GpReader } from '../../infra/clickhouse/gp-reader.js';
import type { VpnDayRow, VpnSessionStore } from '../../infra/db/vpn-sessions.js';
import { MAX_OPEN_MS, PAIR_VERSION, pairSessions, taipeiDay, taipeiDayStart, type VpnSession } from './core/pairing.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/**
 * D 結束後多久才定稿:D 的連線要讀到 D+1 24:00 的事件;D+1 的 FTP 檔在 D+2 約 06:00 匯出、每小時補漏(約 07:00 寫進 ClickHouse),
 * 所以等到 D+2 08:00(D 結束後 32 小時)才定稿,漏收的登出補進來後還會重算(VP-2 審查)
 */
export const FINAL_AFTER_MS = 32 * HOUR_MS;
/** failed 的日子初次重試間隔(之後依連續失敗次數指數退避,上限 MAX_FAILED_BACKOFF_MS;資安審查 M1 / VP-6) */
export const FAILED_RETRY_MS = 3 * HOUR_MS;
/** 同一天連續失敗退避上限(24 小時) */
export const MAX_FAILED_BACKOFF_MS = 24 * HOUR_MS;
/** 同一天連續失敗自動重試上限(達上限後今日停止自動重試,可手動 runDay 或隔天再試) */
export const MAX_DAY_RETRIES = 5;
/** 每天幾點(台灣時間)開始算前一天 */
export const DAILY_HOUR = 3;
/** 一次檢查最多處理幾天(第一次上線或停機很久後,分多個小時補完) */
export const DAYS_PER_RUN = 14;
/** ClickHouse 保留期限的安全邊界:D 00:00 要比「現在 − 保留天數」晚這麼多,才確定 TTL 還沒刪到 D */
const TTL_MARGIN_MS = 2 * HOUR_MS;

/** 計算第 N 次連續失敗後的退避時間(第 1 次 3h、第 2 次 6h、第 3 次 12h、第 4 次起上限 24h) */
export function failedBackoffMs(consecutiveFailures: number): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(FAILED_RETRY_MS * 2 ** (n - 1), MAX_FAILED_BACKOFF_MS);
}

type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

export interface VpnSessionService {
  /** 算一天(YYYY-MM-DD,台灣日期);回傳狀態與筆數 */
  runDay(day: string, signal?: AbortSignal): Promise<{ day: string; status: VpnDayRow['status']; sessions: number; open: number; error?: string }>;
  /** 補還沒定稿的日子(排程每小時呼叫;測試直接呼叫) */
  catchUp(signal?: AbortSignal): Promise<{ day: string; status: string }[]>;
  /** 刪除超過保留年限的紀錄;回傳刪除筆數 */
  purge(): Promise<number>;
  /** 排程的一次檢查(同一小時只做一次;測試直接呼叫) */
  runOnce(): Promise<void>;
  start(): void;
  stop(): void;
}

/** 錯誤訊息只留分類(ClickHouse / 資料庫的原文可能帶資料) */
export function vpnErrText(e: unknown): string {
  const x = e as { name?: string; code?: unknown };
  if (x?.name === 'ClickHouseError') return `ClickHouse 查詢失敗${typeof x.code === 'number' ? `(code ${x.code})` : ''}`;
  if (typeof x?.code === 'string' && x.code.startsWith('NETOPS_')) return x.code;
  if (x?.name === 'RequestError' || x?.name === 'ConnectionError' || x?.name === 'TransactionError') return `資料庫錯誤(${x.name})`;
  return `日結失敗(${x?.name ?? 'Error'})`;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createVpnSessionService(deps: {
  store: VpnSessionStore;
  reader: GpReader;
  /** pa_globalprotect 保留天數(NETOPS_TTL_GP_DAYS) */
  ttlDays: number;
  /** vpn_session 保留天數(NETOPS_VPN_SESSION_KEEP_DAYS) */
  keepDays: number;
  /** VP-5:該日從 partial 變為 final(32 小時定案)後通知重算 VPN 每日統計與未發布草稿 */
  onDayFinalized?: (day: string) => Promise<void>;
  /** V5-M4:重啟後比對已 final 但尚未於定案後重算每日統計的日子,由 catchUp 一併補算 */
  findUnfinalizedRollupDays?: (fromDay: string, toDay: string, finalDays: readonly VpnDayRow[]) => Promise<string[]>;
  log?: Log;
  now?: () => number;
  scheduleEnabled?: boolean;
}): VpnSessionService {
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let lastHour = '';
  let lastPurgeDay = '';
  /** V5-M4:記錄 onDayFinalized 失敗待重試的日子 */
  const pendingFinalizeDays = new Set<string>();
  /** VP-6:記錄每一天連續日結失敗次數與退避狀態(達 MAX_DAY_RETRIES 後當日停止自動重試,隔天或手動 runDay 重置) */
  const failTracker = new Map<string, { count: number; lastFailAt: number; exhaustedOnDay: string | null }>();
  const stopCtl = new AbortController();

  async function invokeOnDayFinalized(day: string): Promise<boolean> {
    if (!deps.onDayFinalized) return true;
    try {
      await deps.onDayFinalized(day);
      pendingFinalizeDays.delete(day);
      return true;
    } catch (e) {
      pendingFinalizeDays.add(day);
      deps.log?.warn({ day, error: vpnErrText(e) }, 'VPN 定案後重算每日統計與草稿失敗,將於下一小時重試');
      return false;
    }
  }

  async function runDay(day: string, signal?: AbortSignal) {
    if (!DAY_RE.test(day)) throw new Error(`日期格式必須為 YYYY-MM-DD:${day}`);
    const t = now();
    const from = taipeiDayStart(day);
    const end = from + DAY_MS;
    if (end > t) throw new Error(`${day} 還沒結束`);
    if (from < t - deps.ttlDays * DAY_MS + TTL_MARGIN_MS) throw new Error(`${day} 已超過 GlobalProtect 原始資料保留期限,不重算`);
    try {
      const earliest = await deps.reader.earliest(signal);
      if (earliest === null || earliest >= end) {
        const reason = earliest === null ? 'GlobalProtect 尚無資料' : `早於 GlobalProtect 最早資料(${taipeiDay(earliest)})`;
        await deps.store.recordDay(day, 'nodata', PAIR_VERSION, reason, new Date(t));
        failTracker.delete(day);
        return { day, status: 'nodata' as const, sessions: 0, open: 0 };
      }
      const until = Math.min(end + MAX_OPEN_MS, t);
      const events = await deps.reader.sessionEvents(from, until, signal);
      const sessions: VpnSession[] = pairSessions(events, { until }).filter((s) => s.loginAt >= from && s.loginAt < end);
      const open = sessions.filter((s) => s.endReason === 'open').length;
      const status: 'final' | 'partial' = open === 0 && t >= end + FINAL_AFTER_MS ? 'final' : 'partial';
      await deps.store.replaceDay(day, sessions, status, PAIR_VERSION, new Date(t));
      failTracker.delete(day);
      if (status === 'final') {
        await invokeOnDayFinalized(day);
      }
      return { day, status, sessions: sessions.length, open };
    } catch (e) {
      // 服務停止造成的中斷:不記 failed(下次啟動這一天仍不是 final,會續跑),不寫資料庫(連線可能已關)
      if (signal?.aborted) throw e;
      const error = vpnErrText(e);
      const failAt = now();
      const prevFail = failTracker.get(day);
      const count = (prevFail?.count ?? 0) + 1;
      const exhausted = count >= MAX_DAY_RETRIES;
      const exhaustedOnDay = exhausted ? taipeiDay(failAt) : null;
      failTracker.set(day, { count, lastFailAt: failAt, exhaustedOnDay });
      const recordedError = exhausted ? `連續失敗 ${count} 次達上限:${error}` : error;
      await deps.store.recordDay(day, 'failed', PAIR_VERSION, recordedError, new Date(failAt)).catch(() => undefined);
      if (exhausted) {
        deps.log?.warn({ day, error, consecutiveFailures: count, maxRetries: MAX_DAY_RETRIES }, 'VPN 連線紀錄日結連續失敗達上限,今日停止自動重試(可手動或隔天再試)');
      } else {
        const nextWaitHours = Math.round(failedBackoffMs(count) / HOUR_MS);
        deps.log?.warn({ day, error, consecutiveFailures: count, nextWaitHours }, `VPN 連線紀錄日結失敗,${nextWaitHours} 小時後重試`);
      }
      return { day, status: 'failed' as const, sessions: 0, open: 0, error: recordedError };
    }
  }

  /** 要處理的日子:保留期限內、不早於最早資料、到「昨天(03:00 之後)/ 前天(03:00 之前)」為止,還沒定稿的 */
  async function catchUp(signal?: AbortSignal) {
    const t = now();
    const today = taipeiDay(t);
    const hour = new Date(t + 8 * HOUR_MS).getUTCHours();
    const lastDay = taipeiDay(taipeiDayStart(today) - (hour >= DAILY_HOUR ? 1 : 2) * DAY_MS);
    let firstStart = taipeiDayStart(taipeiDay(t - deps.ttlDays * DAY_MS + TTL_MARGIN_MS));
    if (firstStart < t - deps.ttlDays * DAY_MS + TTL_MARGIN_MS) firstStart += DAY_MS;
    const earliest = await deps.reader.earliest(signal);
    if (earliest === null) return [];
    // 不早於表內最早資料,也不早於保留年限(已刪的日子不重算寫回;資安審查 M2)
    firstStart = Math.max(firstStart, taipeiDayStart(taipeiDay(earliest)), taipeiDayStart(today) - deps.keepDays * DAY_MS);
    const firstDay = taipeiDay(firstStart);
    if (firstDay > lastDay) return [];
    const done = new Map((await deps.store.readDays(firstDay, lastDay)).map((r) => [r.day, r]));
    const todo: string[] = [];
    for (let s = firstStart; taipeiDay(s) <= lastDay; s += DAY_MS) {
      const d = taipeiDay(s);
      const r = done.get(d);
      if (r && (r.status === 'final' || r.status === 'nodata') && r.pairVersion >= PAIR_VERSION) continue;
      let tracked = failTracker.get(d);
      if (tracked?.exhaustedOnDay) {
        if (tracked.exhaustedOnDay === today) continue;
        // 隔天重置失敗次數,允許重新嘗試
        failTracker.delete(d);
        tracked = undefined;
      }
      if (tracked && tracked.count > 0) {
        const refAt = r ? Math.max(Date.parse(r.computedAt), tracked.lastFailAt) : tracked.lastFailAt;
        if (t - refAt < failedBackoffMs(tracked.count)) continue;
      } else if (r && r.status === 'failed' && t - Date.parse(r.computedAt) < FAILED_RETRY_MS) {
        continue;
      }
      todo.push(d);
    }
    // 新的日子先算:一直失敗的舊日子或第一次回補很多天時,昨天的紀錄不會被擋住(VP-2 審查)
    todo.reverse();
    const out: { day: string; status: string }[] = [];
    const freshlyFinalized = new Set<string>();
    for (const d of todo.slice(0, DAYS_PER_RUN)) {
      if (signal?.aborted) break;
      const r = await runDay(d, signal);
      out.push({ day: d, status: r.status });
      if (r.status === 'final' && !pendingFinalizeDays.has(d)) freshlyFinalized.add(d);
    }

    // V5-M4:補算前次 onDayFinalized 失敗的日子,以及重啟後偵測到「已 final 但每日統計未於定案後重算」的日子
    if (deps.onDayFinalized && !signal?.aborted) {
      const retrySet = new Set<string>(pendingFinalizeDays);
      if (deps.findUnfinalizedRollupDays) {
        const finalRows = [...done.values()].filter((r) => r.status === 'final');
        if (finalRows.length) {
          try {
            const stale = await deps.findUnfinalizedRollupDays(firstDay, lastDay, finalRows);
            for (const d of stale) retrySet.add(d);
          } catch (e) {
            deps.log?.warn({ error: vpnErrText(e) }, '檢查 VPN 定案補算狀態失敗,下一小時重試');
          }
        }
      }
      const retryDays = [...retrySet].filter((d) => !freshlyFinalized.has(d)).sort().reverse();
      for (const d of retryDays.slice(0, DAYS_PER_RUN)) {
        if (signal?.aborted) break;
        await invokeOnDayFinalized(d);
      }
    }

    if (out.length) deps.log?.info({ days: out }, 'VPN 連線紀錄日結');
    return out;
  }

  async function purge() {
    const t = now();
    const before = taipeiDay(taipeiDayStart(taipeiDay(t)) - deps.keepDays * DAY_MS);
    const n = await deps.store.purgeBefore(before);
    if (n) deps.log?.info({ before, deleted: n }, 'VPN 連線紀錄超過保留年限,已刪除');
    return n;
  }

  async function tick() {
    if (running) return;
    const t = now();
    const hourKey = new Date(t + 8 * HOUR_MS).toISOString().slice(0, 13);
    if (hourKey === lastHour) return;
    lastHour = hourKey;
    running = true;
    try {
      try {
        await catchUp(stopCtl.signal);
      } catch (e) {
        // ClickHouse / 資料庫暫時無法使用:下一小時再試
        if (!stopCtl.signal.aborted) deps.log?.warn({ error: vpnErrText(e) }, 'VPN 連線紀錄日結檢查失敗,下一小時重試');
      }
      // 保留年限刪除和 ClickHouse 無關:ClickHouse 長期無法使用時也照刪(資安審查 M3)
      const today = taipeiDay(t);
      if (lastPurgeDay !== today && !stopCtl.signal.aborted) {
        try {
          await purge();
          lastPurgeDay = today;
        } catch (e) {
          deps.log?.warn({ error: vpnErrText(e) }, 'VPN 連線紀錄保留年限刪除失敗,下一小時重試');
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    runDay,
    catchUp,
    purge,
    runOnce: tick,
    start() {
      if (deps.scheduleEnabled === false || timer) return;
      timer = setInterval(() => void tick(), 60_000);
      timer.unref();
      void tick();
    },
    stop() {
      stopCtl.abort();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
