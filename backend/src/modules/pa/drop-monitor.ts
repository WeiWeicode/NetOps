/**
 * PA log 遺失監看:每分鐘讀 netops-pa 心跳的累計計數,dropped(速率上限 / 佇列滿)與 redisFailed(寫 Redis 失敗)增加就是丟了 log。
 * 起因:2026-12-21~23 netops-redis 滿,丟了兩天 log 沒有人知道。遺失期間存檔(重啟後仍在),給流量總覽提示;開始與結束各記一筆日誌。
 * 心跳計數是收集器啟動後累計,startedAt 變了就從 0 重新算;本服務停止期間的遺失會在下次讀到時補記。
 */
import type { PaLiveRedis } from '../../infra/redis/index.js';
import type { PaStore } from '../../infra/store/pa.js';

export const DROP_CHECK_MS = 60_000;
/** 這麼久沒有再丟才算結束(Redis 接近滿時會時好時壞,避免切成很多段) */
export const DROP_QUIET_MS = 10 * 60_000;
const KEEP_MS = 92 * 86_400_000;
const MAX_WINDOWS = 500;

export interface DropWindow {
  /** UTC 毫秒;from 是發現前一次檢查的時間 */
  from: number;
  to: number;
  count: number;
}
export interface DropState {
  startedAt: string;
  lost: number;
  checkedAt: number;
  /** 最後一段還沒結束(DROP_QUIET_MS 內還有丟) */
  active: boolean;
  /** 舊的在前 */
  windows: DropWindow[];
}

const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : 0);

/** 前一次狀態 + 這次心跳 → 新狀態(純函式)。第一次執行只記基準,不知道之前何時丟的,不算遺失 */
export function nextDropState(prev: DropState | null, hb: Record<string, string>, nowMs: number): DropState {
  const lost = num(hb.dropped) + num(hb.redisFailed);
  const startedAt = hb.startedAt ?? '';
  if (!prev) return { startedAt, lost, checkedAt: nowMs, active: false, windows: [] };
  const restarted = prev.startedAt !== startedAt || lost < prev.lost;
  const delta = restarted ? lost : lost - prev.lost;
  const windows = prev.windows.filter((w) => nowMs - w.to < KEEP_MS).map((w) => ({ ...w }));
  let active = prev.active;
  if (delta > 0) {
    const last = windows.at(-1);
    if (active && last) {
      last.to = nowMs;
      last.count += delta;
    } else {
      const started = restarted ? Date.parse(startedAt) : NaN;
      windows.push({ from: Number.isFinite(started) ? Math.min(nowMs, Math.max(started, prev.checkedAt)) : prev.checkedAt, to: nowMs, count: delta });
      active = true;
    }
  } else if (active && nowMs - (windows.at(-1)?.to ?? 0) >= DROP_QUIET_MS) active = false;
  return { startedAt, lost, checkedAt: nowMs, active, windows: windows.slice(-MAX_WINDOWS) };
}

export function createDropMonitor({
  redis,
  store,
  log,
  now = Date.now,
}: {
  redis: Pick<PaLiveRedis, 'heartbeat'>;
  store: Pick<PaStore, 'loadDrops' | 'saveDrops'>;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
  now?: () => number;
}) {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  async function check() {
    if (running) return;
    running = true;
    try {
      const hb = await redis.heartbeat();
      if (!hb) return;
      const prev = store.loadDrops();
      const next = nextDropState(prev, hb, now());
      store.saveDrops(next);
      const w = next.windows.at(-1);
      if (next.active && !prev?.active) log.warn({ count: w?.count }, 'PA log 遺失:netops-pa 正在丟棄 log(Redis 寫入失敗或超過速率上限)');
      if (!next.active && prev?.active && w) log.warn({ count: w.count, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() }, 'PA log 遺失已停止');
    } catch (err) {
      // Redis 讀不到由即時監控記錄;計數是累計的,下次讀到會補算
      log.info({ err: (err as Error).name }, 'PA log 遺失檢查失敗,下次再試');
    } finally {
      running = false;
    }
  }
  return {
    check,
    start() {
      if (timer) return;
      timer = setInterval(() => void check(), DROP_CHECK_MS);
      timer.unref();
      void check();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
