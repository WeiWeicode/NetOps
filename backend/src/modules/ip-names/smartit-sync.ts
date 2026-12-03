/**
 * SmartIT 比對服務(AV-1;AD-VIZ-PLAN §4.2,需求方 Q3、Q5):
 *   - 每天 SMARTIT_SYNC_HOUR 點(台灣時間,預設 07:00)自動比對一次,也可手動「立即比對」;內容變更只產生待確認結果,**不自動寫入**
 *   - 例外:內容相同、只有回報時間較新的列直接更新 lastSeenAt(需求方 2026-12-01「自動更新時間」)
 *   - 待確認結果經 infra/store 存檔(含對照表版本);確認時版本不同(比對後被改過)回 409,要重新比對
 *   - 可全部確認或只確認勾選的 IP;確認後(版本已變)待確認結果清除,其餘未確認的要重新比對
 *   - 連線失敗不影響對照表與 PA / AD 畫面;狀態顯示最後成功時間與錯誤
 *   - 單一容器內排程(AGENT.md §7.3),同一時間只跑一次比對
 * 姓名、部門、工號是個資:日誌只寫筆數與錯誤分類。
 */
import { randomUUID } from 'node:crypto';
import { AppError } from '../../errors.js';
import type { IpNameStore } from '../../infra/store/index.js';
import { SmartItDbError, type SmartItSource } from '../../infra/mssql/smartit.js';
import type { IpNameEntry } from './core.js';
import type { IpNameService } from './service.js';
import { compareSmartIt, type SmartItChange, type SmartItOptional, type SmartItWarning } from './smartit.js';

export interface SmartItPending {
  id: string;
  /** 比對完成時間 */
  createdAt: string;
  trigger: 'schedule' | 'manual';
  /** 比對時的對照表版本 */
  baseVersion: number;
  /** touched:已直接更新回報時間的列數(不需確認);optional:可勾選的警告列(AC-09;舊存檔沒有此欄) */
  counts: { added: number; changed: number; unchanged: number; touched: number; warnings: number; optional?: number };
  stats: { rows: number; live: number; ips: number; proposed: number };
  added: IpNameEntry[];
  changed: SmartItChange[];
  warnings: SmartItWarning[];
  /** 可勾選寫入的警告列(非工號帳號,只寫電腦名稱;預設不寫入,AC-09)。AC-09 之前的存檔沒有此欄 */
  optional?: SmartItOptional[];
}

/** 最近一次成功比對的筆數(不含個資;沒有待確認時畫面也能顯示自動更新與警告筆數) */
type LastResult = { counts: SmartItPending['counts']; stats: SmartItPending['stats'] };

interface StatusFile {
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
  lastResult?: LastResult | null;
}

export interface SmartItStatus {
  enabled: boolean;
  /** 每天自動比對的時間(HH:00,台灣時間);不自動時 null */
  scheduleAt: string | null;
  nextRunAt: string | null;
  running: boolean;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
  /** 最近一次成功比對的筆數(counts、stats);沒有比對過為 null */
  lastResult: LastResult | null;
  /** 待確認摘要;stale = 比對後對照表已被修改(要重新比對) */
  pending: { id: string; createdAt: string; trigger: 'schedule' | 'manual'; counts: SmartItPending['counts']; stale: boolean } | null;
}

type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

const TAIPEI_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
/** 待確認清單每類上限(SmartIT 約 400 台,留餘裕) */
const MAX_ITEMS = 20_000;

/** 下一次 hour:00(台灣時間)的時間戳 */
export function nextRunMs(nowMs: number, hour: number): number {
  const local = nowMs + TAIPEI_MS;
  let t = Math.floor(local / DAY_MS) * DAY_MS + hour * 3600_000;
  if (t <= local) t += DAY_MS;
  return t - TAIPEI_MS;
}

export type SmartItSyncService = ReturnType<typeof createSmartItSync>;

export function createSmartItSync(deps: {
  source: SmartItSource | null;
  ipNames: Pick<IpNameService, 'snapshot' | 'upsertFromSync' | 'touchLastSeen'>;
  store: Pick<IpNameStore, 'readSmartItPending' | 'saveSmartItPending' | 'removeSmartItPending' | 'readSmartItStatus' | 'saveSmartItStatus'>;
  log: Log;
  /** 每天幾點自動比對;-1 = 不自動 */
  syncHour: number;
  now?: () => number;
  /** 「立即比對」上次結束後多久內不能再觸發(預設 60 秒;security-auditor L2) */
  cooldownMs?: number;
}) {
  const cooldownMs = deps.cooldownMs ?? 60_000;
  let lastEndMs = 0;
  const now = deps.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let next: number | null = null;
  let stopped = false;

  const disabled = () => new AppError(503, 'NETOPS_SMARTIT_DISABLED', 'SmartIT 比對未啟用(主機尚未設定 SmartIT 資料庫連線)');
  const notFound = () => new AppError(404, 'NETOPS_SMARTIT_PENDING_NOT_FOUND', '沒有待確認的 SmartIT 比對結果(可能已確認、取消或重新比對),請重新比對');
  const readStatus = (): Required<StatusFile> => ({ lastRunAt: null, lastSuccessAt: null, lastError: null, lastResult: null, ...deps.store.readSmartItStatus<StatusFile>() });
  const readPending = () => deps.store.readSmartItPending<SmartItPending>();

  async function run(trigger: 'schedule' | 'manual'): Promise<void> {
    const source = deps.source;
    if (!source) throw disabled();
    const st = readStatus();
    const startedAt = iso();
    try {
      const { rows, people } = await source.fetch();
      const snap = deps.ipNames.snapshot();
      const diff = compareSmartIt([...snap.entries], rows, people, { at: iso(), by: 'SmartIT 比對', newId: randomUUID });
      // 只有回報時間較新的列直接更新(同步執行,和 snapshot 之間沒有其他寫入);待確認的基準版本用更新後的版本
      const touch = deps.ipNames.touchLastSeen(diff.touched);
      const pending: SmartItPending = {
        id: randomUUID(),
        createdAt: iso(),
        trigger,
        baseVersion: touch.version,
        counts: { added: diff.added.length, changed: diff.changed.length, unchanged: diff.unchanged, touched: touch.touched, warnings: diff.warnings.length, optional: diff.optional.length },
        stats: diff.stats,
        added: diff.added.slice(0, MAX_ITEMS),
        changed: diff.changed.slice(0, MAX_ITEMS),
        warnings: diff.warnings.slice(0, MAX_ITEMS),
        optional: diff.optional.slice(0, MAX_ITEMS),
      };
      // 沒有差異(也沒有可勾選的警告列)時不留待確認(避免畫面一直顯示「0 筆待確認」)
      if (pending.stats.proposed || diff.optional.length) deps.store.saveSmartItPending(pending);
      else deps.store.removeSmartItPending();
      deps.store.saveSmartItStatus({ lastRunAt: startedAt, lastSuccessAt: pending.createdAt, lastError: null, lastResult: { counts: pending.counts, stats: pending.stats } } satisfies StatusFile);
      deps.log.info({ trigger, ...pending.counts, rows: diff.stats.rows }, 'SmartIT 比對完成');
    } catch (err) {
      const e = err instanceof SmartItDbError ? { code: 'NETOPS_SMARTIT_UNAVAILABLE', message: err.message } : { code: 'NETOPS_SMARTIT_FAILED', message: 'SmartIT 比對失敗' };
      deps.store.saveSmartItStatus({ lastRunAt: startedAt, lastSuccessAt: st.lastSuccessAt, lastError: { ...e, at: iso() }, lastResult: st.lastResult ?? null } satisfies StatusFile);
      // 原始錯誤只記分類、錯誤名稱與代碼,不記訊息原文(可能含帳號或資料內容)
      const detail = err instanceof SmartItDbError ? { reason: err.reason } : { reason: 'internal', errName: (err as Error)?.name, errCode: (err as NodeJS.ErrnoException)?.code };
      deps.log.warn({ trigger, code: e.code, ...detail }, 'SmartIT 比對失敗');
      throw new AppError(502, e.code, e.message);
    }
  }

  /** 同一時間只跑一次;已在跑時等同一次 */
  function runOnce(trigger: 'schedule' | 'manual'): Promise<void> {
    if (!deps.source) return Promise.reject(disabled());
    if (!running) running = run(trigger).finally(() => ((running = null), (lastEndMs = now())));
    return running;
  }

  function schedule() {
    if (!deps.source || deps.syncHour < 0 || stopped) return;
    next = nextRunMs(now(), deps.syncHour);
    timer = setTimeout(() => {
      void runOnce('schedule')
        .catch(() => undefined)
        .finally(schedule);
    }, Math.max(0, next - now()));
    timer.unref();
  }

  return {
    status(): SmartItStatus {
      const st = readStatus();
      const p = readPending();
      const enabled = !!deps.source;
      const auto = enabled && deps.syncHour >= 0;
      return {
        enabled,
        scheduleAt: auto ? `${String(deps.syncHour).padStart(2, '0')}:00` : null,
        nextRunAt: auto ? new Date(next ?? nextRunMs(now(), deps.syncHour)).toISOString() : null,
        running: !!running,
        ...st,
        pending: p ? { id: p.id, createdAt: p.createdAt, trigger: p.trigger, counts: p.counts, stale: p.baseVersion !== deps.ipNames.snapshot().version } : null,
      };
    },
    /** 立即比對:在背景執行(連線與查詢可能超過路由逾時,AGENT.md §7.3),回目前狀態;未啟用 503 */
    compareNow(): SmartItStatus {
      if (!deps.source) throw disabled();
      if (!running && lastEndMs && now() - lastEndMs < cooldownMs) {
        throw new AppError(429, 'NETOPS_SMARTIT_TOO_SOON', `上一次比對剛結束,請 ${Math.ceil((cooldownMs - (now() - lastEndMs)) / 1000)} 秒後再試`);
      }
      void runOnce('manual').catch(() => undefined);
      return this.status();
    },
    /** 測試與排程用:跑一次並等結果(失敗丟 AppError) */
    runOnce,
    pending(): SmartItPending & { stale: boolean } {
      const p = readPending();
      if (!p) throw notFound();
      return { ...p, stale: p.baseVersion !== deps.ipNames.snapshot().version };
    },
    /**
     * 確認:ips 省略 = 全部「新增 + 覆蓋」(不含可勾選的警告列 optional);帶 ips 只寫入這些 IP,其餘不動。
     * 可勾選的警告列(AC-09)只有出現在 ips 時才寫入(預設不勾)
     */
    confirm(id: string, ips: string[] | undefined, by: string) {
      const p = readPending();
      if (!p || p.id !== id) throw notFound();
      if (p.baseVersion !== deps.ipNames.snapshot().version) {
        deps.store.removeSmartItPending();
        throw new AppError(409, 'NETOPS_SMARTIT_STALE', '比對之後對照表已被修改,請重新比對');
      }
      const all = new Set([...p.added.map((e) => e.ip), ...p.changed.map((c) => c.after.ip)]);
      const opt = p.optional ?? [];
      const optIps = new Set(opt.map((o) => o.ip));
      const pick = ips ? new Set(ips) : all;
      const unknown = [...pick].filter((ip) => !all.has(ip) && !optIps.has(ip));
      if (unknown.length) throw new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field: 'ips', message: `不在待確認清單:${unknown.slice(0, 5).join('、')}` }]);
      const at = iso();
      const stampIt = (e: IpNameEntry): IpNameEntry => ({ ...e, updatedAt: at, updatedBy: by });
      const added = p.added.filter((e) => pick.has(e.ip)).map(stampIt);
      const changed = p.changed.filter((c) => pick.has(c.after.ip)).map((c) => stampIt(c.after));
      const optional = opt.filter((o) => pick.has(o.ip)).map((o) => stampIt(o.after));
      const r = deps.ipNames.upsertFromSync(p.baseVersion, [...changed, ...added, ...optional]);
      deps.store.removeSmartItPending();
      deps.log.info({ added: added.length, changed: changed.length, optional: optional.length }, 'SmartIT 比對結果已確認');
      // skipped 維持原意(新增 + 覆蓋中沒寫入的);可勾選的另外算 optionalSkipped(code review #5)
      return { added: added.length, changed: changed.length, skipped: all.size - added.length - changed.length, optional: optional.length, optionalSkipped: optIps.size - optional.length, total: r.total };
    },
    /** 取消(冪等;id 不同時不動) */
    discard(id: string) {
      const p = readPending();
      if (p && p.id === id) deps.store.removeSmartItPending();
    },
    start: schedule,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
