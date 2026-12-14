/**
 * GlobalProtect FTP 補漏(VP-1;docs/VPN-REPORT-PLAN.md §4、VP-0 報告 docs/archive/test-reports/2026-12-09-vpn-vp0.md §2.1)。
 * 即時轉送偶爾會漏(VP-0:12/07 少約 0.1%),PA 每天約 06:00 把前一天的 GlobalProtect log 匯出到 FTP /globalprotect(只留 10 天)。
 * netops-ingest 每 intervalMs(預設 1 小時)自動執行,不需要手動送工作(和 TRAFFIC / AD 的補漏不同:檔案小、範圍固定):
 *   1. 列 FTP 目錄(只讀,AGENT.md §7.4);已處理過、大小與修改時間沒變的檔略過;FTP 已經沒有的檔的紀錄清掉
 *   2. 修改時間早於開始保存時間的檔整個略過(Q10:從 VP-1 上線那天起算,不補更早的歷史;也不補超過保留期限的列)
 *   3. 逐列串流讀 CSV(不落地),只取 [開始保存或保留期限, 現在 + 5 分鐘) 內的列,轉成和即時轉送相同的列(gp-rows.ts)
 *   4. 查 ClickHouse 這段時間已有的去重鍵,只寫缺的列(source = 'ftp')。同一個檔內重複的列也只寫一次
 * 表是 ReplacingMergeTree(migrations/007):這裡的比對只是讓補寫筆數準確、少產生重複列;
 * 即時與補漏的先後(ingest 停機時 Stream 裡還沒寫的列)由表的合併與查詢 FINAL 去重。
 * 去重 token 由批次內容的雜湊組成:重做時已寫過的列被比對掉、批次內容不同,不會被誤判成重送而略過。
 */
import { createHash } from 'node:crypto';
import { ClickHouseError, type ClickHouseWriter } from '../infra/clickhouse/index.js';
import type { Ftp, FtpEntry } from '../infra/ftp/index.js';
import type { GpBackfillState, GpFileResult } from '../infra/redis/gp-backfill.js';
import { readLog } from '../modules/pa/core/palog.js';
import { EVENT_TYPES } from '../modules/pa-events/core/paevents.js';
import { gpRowKey, toGpRecordRow } from './gp-rows.js';
import { parsePaTime } from './rows.js';

const BATCH = 5000;
const DAY_MS = 86_400_000;
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
/** 時間比現在晚多少以內仍接受(PA-560 時鐘比主機快約半分鐘,VP-0 §2.2) */
const FUTURE_SLACK_MS = 5 * 60_000;
/** 一個檔最多幾列(平常每天 1–2 萬列;超過視為異常檔,這個檔失敗,不撐爆記憶體) */
export const GP_ROWS_MAX = 200_000;
/**
 * 一個檔待寫的資料最多幾 bytes(列數上限之外再限大小:單列欄位截斷後最大約 5 KB;資安審查 M2)。
 * netops-ingest 容器 512m、沒有 swap,還要容納 gpKeys 的鍵集合與 PA / AD / GP 三個 Writer 的批次:平常一天 5–12 MB,上限 64 MB(Gemini 審查 !265 #1)
 */
export const GP_BYTES_MAX = 64 * 1024 * 1024;
/** 一個檔內範圍內的列,最早到最晚最多差多久(PA 匯出檔只含一天;超過視為異常檔,也避免 gpKeys 一次讀回整個保留期的鍵) */
export const GP_SPAN_MAX_MS = 2 * DAY_MS;
/** 一輪最多處理幾個檔(FTP 只留 10 天,正常一天一個) */
export const GP_FILES_PER_RUN = 20;
/** FTP 檔名:PA 匯出的 CSV(PA-560_globalprotect_YYYY_MM_DD_last_calendar_day_0.csv) */
export const GP_FILE_RE = /^[\w.-]{1,200}\.csv(\.gz)?$/i;

type Log = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface GpBackfillDeps {
  ch: Pick<ClickHouseWriter, 'insertJson' | 'gpKeys'>;
  ftp: Ftp;
  state: GpBackfillState;
  log: Log;
  signal: AbortSignal;
  /** dir:FTP_GLOBALPROTECT_DIR;ttlDays:pa_globalprotect 保留天數 */
  rules: { dir: string; ttlDays: number };
  now?: () => number;
  /** 心跳狀態(gpBackfillLoop 傳入) */
  status?: GpBackfillStatus;
}

/** 心跳顯示用的狀態(main.ts 讀) */
export class GpBackfillStatus {
  lastRunAt: string | null = null;
  /** 上一輪處理的檔數(略過的不算)與補寫筆數 */
  lastFiles = 0;
  lastInserted = 0;
  /** 上一輪失敗的檔數 */
  lastFailed = 0;
  lastError: string | null = null;
  /** 開始保存的時間(ISO;心跳 gpBackfillSince,方便察覺被改) */
  since: string | null = null;
}

/** UTC 毫秒 → 當天台灣 00:00(UTC 毫秒) */
export const taipeiDayStartMs = (ms: number): number => Math.floor((ms + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS;

/** 錯誤訊息只留分類:FTP 錯誤含路徑與主機回應,ClickHouse 錯誤可能帶資料(同 ad-backfill.ts 資安審查 L3) */
export const gpErrText = (e: unknown): string => {
  const x = e as { code?: unknown; message?: string; name?: string };
  if (typeof x?.code === 'string' && x.code.startsWith('NETOPS_FTP_')) return 'FTP 讀取失敗';
  if (typeof x?.code === 'string' && x.code.startsWith('NETOPS_')) return String(x.message ?? x.code).slice(0, 200);
  // 只有 ClickHouseError 才標 ClickHouse(basic-ftp 的 FTPError 也有數字 code,資安審查 L4)
  if (e instanceof ClickHouseError) return e.code !== undefined ? `ClickHouse 錯誤(code ${e.code})` : 'ClickHouse 無法使用';
  return `補漏失敗(${x?.name ?? 'Error'})`;
};

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
const modifiedText = (e: FtpEntry) => e.modified?.toISOString() ?? e.rawModified ?? '';
/** 去重 token:批次內容的雜湊(同內容重送才會被略過) */
const batchToken = (lines: readonly string[]) => `gpftp:${createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 40)}`;

/** 處理一個 FTP 檔;回傳結果(失敗時拋錯) */
export async function backfillGpFile(
  entry: FtpEntry,
  range: { from: number; to: number },
  deps: Pick<GpBackfillDeps, 'ch' | 'ftp' | 'signal'>,
  /** 測試用:覆寫列數與大小上限(預設 GP_ROWS_MAX、GP_BYTES_MAX) */
  limits: { rows?: number; bytes?: number } = {},
): Promise<Omit<GpFileResult, 'size' | 'modified' | 'state' | 'at' | 'error'>> {
  const { ch, ftp, signal } = deps;
  const rowsMax = limits.rows ?? GP_ROWS_MAX;
  const bytesMax = limits.bytes ?? GP_BYTES_MAX;
  const c = { read: 0, inserted: 0, skipped: 0, outOfRange: 0, badTime: 0 };
  const aborted = () => fail('NETOPS_BACKFILL_ABORTED', 'netops-ingest 停止,補漏中斷;下一輪重做(只補缺的列)');
  // 先序列化成 JSON 再存成 Buffer(放在 V8 heap 外),同 backfill.ts
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let minMs = Infinity;
  let maxMs = -Infinity;
  const opened = await ftp.openStream(entry.path, { signal });
  let bytes = 0;
  opened.stream.on('data', (chunk: Buffer) => (bytes += chunk.length));
  try {
    await readLog(
      opened.stream,
      entry.name,
      (r: Record<string, unknown>) => {
        if (signal.aborted) return false;
        c.read++;
        const t = parsePaTime(r.time);
        if (!t) {
          c.badTime++;
          return;
        }
        if (t.ms < range.from || t.ms >= range.to) {
          c.outOfRange++;
          return;
        }
        if (pending.length >= rowsMax) throw fail('NETOPS_BACKFILL_TOO_MANY', `一個 FTP 檔超過 ${rowsMax} 列,視為異常檔`);
        const row = toGpRecordRow(r, null, 'ftp', { badTime: false });
        if (!row) {
          c.badTime++;
          return;
        }
        minMs = Math.min(minMs, t.ms);
        maxMs = Math.max(maxMs, t.ms);
        if (maxMs - minMs > GP_SPAN_MAX_MS) throw fail('NETOPS_BACKFILL_SPAN', 'FTP 檔內的時間跨度超過 2 天,視為異常檔');
        const buf = Buffer.from(JSON.stringify(row));
        pendingBytes += buf.length;
        if (pendingBytes > bytesMax) throw fail('NETOPS_BACKFILL_TOO_LARGE', 'FTP 檔待補的資料超過上限,視為異常檔');
        pending.push(buf);
      },
      // 全部欄位當字串(repeat 由 gp-rows.ts 轉數字)
      { columns: EVENT_TYPES.globalprotect.columns as never, numeric: new Set<string>() },
    );
    if (signal.aborted) throw aborted();
    await opened.done;
    // 中斷或傳輸不完整時串流也會「正常結束」(同 modules/pa/importer.ts):半個檔不寫
    if (entry.size && bytes < entry.size) throw fail('NETOPS_BACKFILL_INCOMPLETE', `FTP 傳輸不完整(${bytes} / ${entry.size} bytes)`);
  } finally {
    opened.abort();
  }
  if (!pending.length) return c;

  const have = await ch.gpKeys(minMs, maxMs + 1000);
  let batch: string[] = [];
  const flush = async () => {
    if (!batch.length) return;
    if (signal.aborted) throw aborted();
    await ch.insertJson('gp', batch, batchToken(batch));
    c.inserted += batch.length;
    batch = [];
  };
  for (const buf of pending) {
    const line = buf.toString();
    const key = gpRowKey(JSON.parse(line) as Record<string, string | number>);
    if (have.has(key)) {
      c.skipped++;
      continue;
    }
    have.add(key);
    batch.push(line);
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  return c;
}

/** 一輪:列目錄 → 逐檔補漏;回傳這一輪的統計 */
export async function runGpBackfill(deps: GpBackfillDeps): Promise<{ files: number; inserted: number; failed: number; lastFileError: string | null }> {
  const { ftp, state, log, signal, rules } = deps;
  const now = (deps.now ?? Date.now)();
  // Q10:第一次執行的那天 00:00 起算;之後固定
  const initial = taipeiDayStartMs(now);
  let since = await state.since(initial);
  // 開始保存時間在未來:Redis 被改過(沒有 ACL;資安審查 L1),不信任,這一輪改用今天 00:00 並告警(否則所有檔都會被標成不在範圍)
  if (since > now) {
    log('warn', 'GlobalProtect 補漏的開始保存時間在未來,改用今天 00:00;請檢查 Redis netops:gp-backfill:since', {});
    since = initial;
  }
  if (deps.status) deps.status.since = new Date(since).toISOString();
  const range = { from: Math.max(since, now - rules.ttlDays * DAY_MS), to: now + FUTURE_SLACK_MS };
  const entries = (await ftp.withSession((s) => s.list(rules.dir), { signal })).filter((e) => !e.dir && GP_FILE_RE.test(e.name));
  await state.prune(new Set(entries.map((e) => e.path)));
  const done = await state.results();
  const out = { files: 0, inserted: 0, failed: 0, lastFileError: null as string | null };
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (signal.aborted) break;
    const modified = modifiedText(e);
    const prev = done.get(e.path);
    if (prev && prev.state === 'done' && prev.size === e.size && prev.modified === modified) continue;
    const base = { size: e.size, modified, at: new Date((deps.now ?? Date.now)()).toISOString() };
    // 修改時間早於範圍起點一天以上:檔內的列都更早(匯出檔只含前一天),不讀。多留一天:FTP LIST 的時間沒有時區,可能差數小時(VP-1 審查)
    if (e.modified && e.modified.getTime() < range.from - DAY_MS) {
      await state.save(e.path, { ...base, state: 'done', read: 0, inserted: 0, skipped: 0, outOfRange: 0, badTime: 0, error: null });
      continue;
    }
    if (out.files >= GP_FILES_PER_RUN) break;
    out.files++;
    try {
      const c = await backfillGpFile(e, range, deps);
      await state.save(e.path, { ...base, state: 'done', ...c, error: null });
      out.inserted += c.inserted;
      log('info', 'GlobalProtect FTP 補漏完成', { file: e.name, ...c });
    } catch (err) {
      out.failed++;
      const error = gpErrText(err);
      out.lastFileError = error;
      await state.save(e.path, { ...base, state: 'failed', read: 0, inserted: 0, skipped: 0, outOfRange: 0, badTime: 0, error }).catch(() => undefined);
      log('warn', 'GlobalProtect FTP 補漏失敗(下一輪重做)', { file: e.name, error });
    }
  }
  return out;
}

/** 背景迴圈:啟動後等 firstDelayMs 執行第一輪,之後每 intervalMs 一輪;錯誤只記錄,下一輪重試 */
export async function gpBackfillLoop(deps: GpBackfillDeps & { status: GpBackfillStatus; intervalMs?: number; firstDelayMs?: number }): Promise<void> {
  const wait = (ms: number) =>
    new Promise<void>((r) => {
      if (deps.signal.aborted) return r();
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        deps.signal.removeEventListener('abort', done);
        r();
      }
      deps.signal.addEventListener('abort', done, { once: true });
    });
  await wait(deps.firstDelayMs ?? 60_000);
  while (!deps.signal.aborted) {
    try {
      const r = await runGpBackfill(deps);
      // 有單檔失敗時 lastError 留最後一個檔的失敗分類(心跳 gpBackfillError 不會因整輪沒拋錯而清空;Gemini 審查 !265 #4)
      Object.assign(deps.status, { lastRunAt: new Date().toISOString(), lastFiles: r.files, lastInserted: r.inserted, lastFailed: r.failed, lastError: r.failed > 0 ? r.lastFileError : null });
    } catch (e) {
      deps.status.lastRunAt = new Date().toISOString();
      deps.status.lastError = gpErrText(e);
      deps.log('warn', 'GlobalProtect FTP 補漏這一輪失敗,下一輪重試', { error: deps.status.lastError });
    }
    await wait(deps.intervalMs ?? 3_600_000);
  }
}
