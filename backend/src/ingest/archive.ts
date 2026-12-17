/**
 * 冷資料 Parquet 歸檔排程(C4;ARCHITECTURE D30、手冊 docs/PA-LOG-CLICKHOUSE-GUIDE.md §8.3)。只在 netops-ingest(單一容器)執行。
 * 原始表(traffic、threat)之外,彙總表(heat_5m / 1h / 1d、hourly_app / src)也每天備份一個檔(2026-11-18 #5;冷明細不讀):
 *   範圍同 TRAFFIC 原始表(彙總表的資料由原始表寫入時產生);不比對來源列數,改成「依賴的原始表重新歸檔後」跟著重做。
 *
 * 每 10 分鐘檢查一次(tick):
 *   1. 台灣時間 02:30 起處理「前一天」;更早還沒歸檔成功的日子(原始表裡還完整的範圍:今天 −(保留天數 − 1)天起)一起補,
 *      失敗的日子 1 小時後重試,直到資料被 TTL 刪除前(正式區 D+29;需求 D+25 告警)
 *   2. 一個檔:ClickHouse 匯出 Parquet(串流)→ 本機暫存(一邊算 SHA-256)→ NAS 上的 .tmp → 重讀 .tmp 比對雜湊 →
 *      ClickHouse 從唯讀掛載讀回 .tmp 的列數 = 來源列數 → 改名成正式檔、寫 .sha256 → manifest 記 ok
 *      (中途任何一步失敗:刪暫存與 .tmp、manifest 記 failed,原本的正式檔不動)
 *   3. 歸檔後來源列數變了(FTP 補漏、去重):每小時比對一次,不同就重新歸檔(覆蓋正式檔)
 *   4. 保留期限(INGEST_ARCHIVE_KEEP_DAYS;測試區 14 天、正式區 0 = 不刪,CQ12 至少 1 年):刪過期的檔,manifest 記 expired
 * NAS 標記檔 pa-archive/.giga-netops-archive 不存在(NAS 沒掛上、容器掛到本機空目錄)時不寫任何檔,心跳 archiveState = nas-missing。
 * 匯出與讀回核對都持有冷查詢鎖(netops:cold:lock,和 netops-api 的冷明細共用;全系統 1 個冷查詢,D35),每 30 秒延長。
 * 心跳:archiveState(ok / late / nas-missing / failing / disabled)、archiveLate(D+N 還沒歸檔成功的日子)、archiveLastOk:<類型>、archiveError。
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, lstat, mkdir, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  addDays,
  ARCHIVE_FILE_PREFIXES,
  ARCHIVE_KIND_LIST,
  archiveFileName,
  archiveRelPath,
  isDay,
  kindDef,
  parseArchiveName,
  taipeiDay,
  type ArchiveKind,
  type ArchiveWriterClient,
  type ColdFileClient,
  type ManifestEntry,
  type RawKind,
  type WindowKind,
} from '../infra/clickhouse/archive.js';
import type { ColdLock } from '../infra/redis/cold-lock.js';

/** 標記檔:有它才寫(同 netops-kb-backup 的 .giga-netops-backup) */
export const ARCHIVE_MARKER = '.giga-netops-archive';
const DAY_MS = 86_400_000;
const TZ_MS = 8 * 3600_000;
/** 每天幾點(台灣時間,分鐘)開始處理前一天:02:30(避開 02:00 知識庫備份) */
export const ARCHIVE_START_MINUTES = 150;
export const ARCHIVE_TICK_MS = 10 * 60_000;
const RETRY_MS = 3600_000;
const RECHECK_MS = 3600_000;
const LOCK_WAIT_MS = 60_000;
const LOCK_REFRESH_MS = 30_000;
/** 延長鎖連續失敗(Redis 斷線)超過這麼久就中止歸檔:鎖 TTL 120 秒,留 30 秒餘裕(code review #1、資安審查 L4) */
const LOCK_LOST_MS = 90_000;
/** 等鎖時的預約(netops-api 看到預約就不接新的冷明細,資安審查 M1);涵蓋一個檔的匯出上限 */
const RESERVE_MS = 20 * 60_000;
/** 一輪最多歸檔幾個檔、檔與檔之間讓出鎖幾秒(補檔期間冷明細還有機會執行;code review #4) */
const MAX_FILES_PER_TICK = 6;
/** 彙總表的檔很小(一天幾 KB~幾 MB):另外計數,和原始表同樣涵蓋 3 天(每天 5 個) */
const MAX_DERIVED_FILES_PER_TICK = 15;
/** 暫存目錄裡本系統的檔名(啟動時清掉) */
const STAGING_RE = new RegExp(`^(${ARCHIVE_FILE_PREFIXES})_[\\d-]+\\.parquet(\\.part)?$`);
const PAUSE_MS = 5_000;
/** 來源列數比對只看最近幾天(FTP 補漏在對帳後幾天內;每小時全範圍 GROUP BY 太重,code review #7) */
const RECHECK_DAYS = 7;
/** 剩餘空間下限(暫存與 NAS 都要):低於就不歸檔(資安審查 M2) */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;
/** 心跳最多列幾個逾期的日子 */
const LATE_SHOW = 10;

export interface ArchiveOptions {
  /** 容器內的 NAS 掛載點(/archive) */
  dir: string;
  /** 本機暫存(WSL 磁碟的 volume) */
  staging: string;
  /** 保留天數;0 = 不刪 */
  keepDays: number;
  /** 前一天起算第幾天還沒歸檔成功就告警(正式區 25) */
  alertDays: number;
  /** 原始表保留天數(重試範圍;彙總表跟著 TRAFFIC);kinds 含 ad 時要有 ad */
  ttlDays: Record<RawKind, number> & Partial<Record<WindowKind, number>>;
  /** 這個 Archiver 負責的種類(預設 PA:ARCHIVE_KIND_LIST;AD 用 AD_ARCHIVE_KIND_LIST、dir 指到 ad-archive) */
  kinds?: readonly ArchiveKind[];
  /** 單一檔案上限(位元組;超過就中止,資安審查 M2) */
  maxBytes: number;
}

export interface ArchiveDeps {
  ch: ArchiveWriterClient;
  cold: ColdFileClient;
  lock: ColdLock;
  log: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
  /** 測試縮短等鎖時間、檔與檔之間的暫停 */
  lockWaitMs?: number;
  pauseMs?: number;
  /** 剩餘空間(測試注入;預設 fs.statfs) */
  freeBytes?: (dir: string) => Promise<number>;
}

export type ArchiveState = 'starting' | 'ok' | 'late' | 'nas-missing' | 'disk-low' | 'failing';

export interface ArchiveStatus {
  state: ArchiveState;
  /** 逾期(D+alertDays 還沒成功)的「類型:日期」 */
  late: string[];
  lastOk: Partial<Record<ArchiveKind, string>>;
  lastError: { message: string; at: string } | null;
  lastRunAt: string | null;
  /** 這次啟動後歸檔成功的檔數 */
  archived: number;
}

/**
 * 錯誤訊息只留一行、截斷;檔案路徑換成 <path>(心跳與 manifest 給內部人員看,原文只寫容器日誌;資安審查 L5)。
 * Node fs 錯誤只留代碼
 */
export const brief = (e: unknown): string => {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `檔案系統錯誤 ${code}`;
  return String((e as Error)?.message ?? e)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/(?:\/[\w.@-]+){2,}/g, '<path>')
    .slice(0, 200);
};
async function defaultFreeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}
const key = (kind: ArchiveKind, day: string) => `${kind}:${day}`;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    if (signal.aborted || ms <= 0) return r();
    // await 的計時器不能 unref:它是唯一待辦時 Node 會當成事件迴圈已結束,promise 永遠不會 resolve(2026-11-12 CI 在 Linux 取消測試)
    const t = setTimeout(r, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
  });
const minutesOfDay = (ms: number) => Math.floor(((ms + TZ_MS) % DAY_MS) / 60_000);
const ageDays = (day: string, today: string) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(p: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(
    createReadStream(p),
    new Transform({
      transform(c, _e, cb) {
        h.update(c);
        cb();
      },
    }),
  );
  return h.digest('hex');
}

/** 告警天數預設:min(25, TRAFFIC 保留天數 − 1),至少 1(測試區 TTL 3 天 → 2) */
export const defaultAlertDays = (ttlTraffic: number) => Math.max(1, Math.min(25, ttlTraffic - 1));

/** 距離原始表到期幾天以內算「快到期」(需求方 2026-12-01:快到期的日子不縮小) */
export const NEAR_EXPIRY_DAYS = 2;
/** unreadable:NAS 已有正式檔但讀不到列數(netops_cold 暫時無法連線等),這次不覆寫、下一輪再試(fail safe;Gemini 複審 note 1407) */
export type KeepReason = 'empty' | 'near-expiry' | 'unreadable';

/**
 * 保留既有歸檔、不用目前來源覆寫的理由(純函式;核對階段與寫入前共用,PA、AD 都適用;MR !205):
 *   empty        來源 0 列而既有歸檔有資料(已被 TTL 刪光)
 *   near-expiry  來源比歸檔少,且這一天距離原始表到期只剩 NEAR_EXPIRY_DAYS 天以內(age ≥ ttlDays − 2):多半是 TTL 正在刪,不是去重
 *   null         可以覆寫:來源不變或變多(補漏),或較新的日子變少(去重,歸檔跟著去重)
 * age:這一天距今天幾天;ttlDays:該類型原始表的保留天數
 */
export function keepReason(src: number, archived: number, age: number, ttlDays: number): Exclude<KeepReason, 'unreadable'> | null {
  if (archived <= 0 || src >= archived) return null;
  if (src <= 0) return 'empty';
  return age >= ttlDays - NEAR_EXPIRY_DAYS ? 'near-expiry' : null;
}

/** 保留既有歸檔(不覆蓋):rows = 既有歸檔列數、src = 目前來源列數 */
export class ArchiveKeptError extends Error {
  constructor(
    readonly reason: KeepReason,
    readonly rows: number,
    readonly src: number,
  ) {
    super(`來源 ${src} 列少於既有歸檔 ${rows} 列(${reason}),保留既有歸檔`);
  }
}

export class Archiver {
  readonly status: ArchiveStatus = { state: 'starting', late: [], lastOk: {}, lastError: null, lastRunAt: null, archived: 0 };
  private readonly nextTry = new Map<string, number>();
  /** 逾期告警每個項目只記一次日誌 */
  private readonly lateLogged = new Set<string>();
  /** 來源 0 列、保留既有歸檔的項目只記一次日誌 */
  private readonly keepLogged = new Set<string>();
  private lastRecheck = 0;
  private retentionDay = '';
  /** 正式檔已改名、但 .sha256 或 manifest 沒寫成功:下一輪強制重做(code review #8) */
  private readonly redo = new Set<string>();
  /** manifest 每個 (類型, 日) 最後的 updated_at:ReplacingMergeTree 以它判斷新舊,時鐘回跳時仍要遞增(code review #2) */
  private readonly stamps = new Map<string, number>();
  private readonly now: () => number;
  readonly kinds: readonly ArchiveKind[];

  constructor(
    private readonly d: ArchiveDeps,
    private readonly o: ArchiveOptions,
  ) {
    this.now = d.now ?? Date.now;
    this.kinds = o.kinds ?? ARCHIVE_KIND_LIST;
    for (const k of this.kinds) {
      const w: WindowKind = kindDef(k).derived?.window ?? (k as WindowKind);
      if (!o.ttlDays[w]) throw new Error(`歸檔設定缺少 ${w} 的原始表保留天數`);
    }
  }

  private seen(entries: readonly ManifestEntry[]) {
    for (const e of entries) this.stamps.set(key(e.kind, e.day), Math.max(this.stamps.get(key(e.kind, e.day)) ?? 0, e.updatedAt));
  }

  /** 遞增的 updated_at */
  private stamp(kind: ArchiveKind, day: string): number {
    const t = Math.max(this.now(), (this.stamps.get(key(kind, day)) ?? 0) + 1);
    this.stamps.set(key(kind, day), t);
    return t;
  }

  /** 類型的原始表保留天數(彙總表跟著 derived.window) */
  private ttlOf(kind: ArchiveKind): number {
    return this.o.ttlDays[kindDef(kind).derived?.window ?? (kind as WindowKind)]!;
  }

  /** 保留既有歸檔:每類型每天只記一次 warn(只含類型:日期與列數) */
  private logKept(kind: ArchiveKind, day: string, reason: KeepReason, rows: number, src: number) {
    // 讀不到既有檔是暫時狀況:每次都記(1 小時一次);其他每項只記一次
    if (reason !== 'unreadable') {
      if (this.keepLogged.has(key(kind, day))) return;
      this.keepLogged.add(key(kind, day));
    }
    const msg =
      reason === 'empty'
        ? '來源已無資料(可能已被 TTL 刪除),保留既有歸檔、不重新歸檔'
        : reason === 'near-expiry'
          ? '快到期的日子來源列數變少(TTL 刪除中),保留既有歸檔、不縮小'
          : '既有歸檔讀不到列數(冷查詢暫時無法使用?),這次不覆寫,1 小時後再試';
    this.d.log('warn', msg, { item: key(kind, day), reason, rows, src });
  }

  private fail(where: string, e: unknown) {
    this.status.lastError = { message: `${where}:${brief(e)}`, at: new Date(this.now()).toISOString() };
  }

  /** 啟動時清掉上次中斷留下的暫存檔(只刪本系統檔名) */
  async cleanStaging(): Promise<void> {
    await mkdir(this.o.staging, { recursive: true });
    for (const name of await readdir(this.o.staging)) if (STAGING_RE.test(name)) await rm(path.join(this.o.staging, name), { force: true });
  }

  /** 一輪:規劃要歸檔的日子 → 逐一歸檔 → 保留期限 → 更新狀態 */
  async tick(signal: AbortSignal): Promise<void> {
    const now = this.now();
    const today = taipeiDay(now);
    // 02:30 前前一天還不處理(最後幾分鐘的 log 可能還在寫入)
    const newest = addDays(today, minutesOfDay(now) >= ARCHIVE_START_MINUTES ? -1 : -2);
    this.status.lastRunAt = new Date(now).toISOString();
    let failed = false;

    const pending: { kind: ArchiveKind; day: string; stale: boolean }[] = [];
    const late: string[] = [];
    const recheck = now - this.lastRecheck >= RECHECK_MS;
    // 原始表 ok 紀錄的 updated_at(彙總表比它舊 = 原始表重新歸檔過,彙總表跟著重做);ARCHIVE_KIND_LIST 原始表在前
    const rawOk = new Map<string, number>();
    try {
      for (const kind of this.kinds) {
        const def = kindDef(kind);
        // 原始表裡還完整的最早一天(同 netops-api 的熱 / 冷分界);彙總表跟著 TRAFFIC
        const oldest = addDays(today, -(this.o.ttlDays[def.derived?.window ?? (kind as WindowKind)]! - 1));
        if (oldest > newest) continue;
        const days: string[] = [];
        for (let d = oldest; d <= newest; d = addDays(d, 1)) days.push(d);
        const rows = (await this.d.ch.manifest(days)).filter((e) => e.kind === kind);
        this.seen(rows);
        const manifest = new Map(rows.map((e) => [e.day, e]));
        const recheckFrom = [oldest, addDays(newest, -(RECHECK_DAYS - 1))].sort().at(-1)!;
        // 彙總表不比對列數(補漏多半只改數值、不改列數),改看依賴的原始表
        const counts = recheck && !def.derived ? await this.d.ch.countDays(kind, recheckFrom, newest) : null;
        for (const day of days) {
          const e = manifest.get(day);
          if (e?.status === 'expired') continue;
          if (e?.status === 'ok') {
            if (!def.derived) rawOk.set(key(kind, day), e.updatedAt);
            this.status.lastOk[kind] = !this.status.lastOk[kind] || day > this.status.lastOk[kind]! ? day : this.status.lastOk[kind];
            // 歸檔後來源列數變了(補漏、去重)、依賴的原始表重新歸檔過,或上次改名後沒寫完:重新歸檔
            const rawNewer = def.derived?.deps.some((dep) => (rawOk.get(key(dep, day)) ?? 0) > e.updatedAt) ?? false;
            const src = counts && day >= recheckFrom ? (counts.get(day) ?? 0) : null;
            // 來源被 TTL 刪光,或快到期的日子來源變少:不可用較少的資料覆寫 NAS 上的備份(MR !205;keepReason)。每項只記一次 warn,略過這一天
            const keep = src === null ? null : keepReason(src, e.rows, ageDays(day, today), this.ttlOf(kind));
            if (keep) {
              this.logKept(kind, day, keep, e.rows, src!);
              continue;
            }
            if (this.redo.has(key(kind, day)) || rawNewer || (src !== null && src !== e.rows)) pending.push({ kind, day, stale: true });
            continue;
          }
          pending.push({ kind, day, stale: false });
          // 逾期告警只看原始表(資料會被 TTL 刪除);彙總表的 TTL 較長,失敗時狀態是 failing(code review #3)
          if (!def.derived && ageDays(day, today) >= this.o.alertDays) late.push(key(kind, day));
        }
      }
      if (recheck) this.lastRecheck = now;
    } catch (e) {
      this.fail('讀取歸檔紀錄', e);
      this.status.state = 'failing';
      return;
    }
    this.status.late = late;
    for (const k of late)
      if (!this.lateLogged.has(k)) {
        this.lateLogged.add(k);
        this.d.log('error', '冷歸檔逾期未成功(資料被 ClickHouse TTL 刪除前要處理)', { item: k });
      }

    if (!(await exists(path.join(this.o.dir, ARCHIVE_MARKER)))) {
      this.status.state = 'nas-missing';
      this.fail('NAS', new Error(`找不到標記檔 ${ARCHIVE_MARKER}(NAS 未掛載或目錄未建立),不寫入`));
      return;
    }

    // 舊的先做(離 TTL 刪除最近);同一天原始表先、彙總表後;重新歸檔排在最後
    const derived = (k: ArchiveKind) => Number(kindDef(k).derived !== null);
    pending.sort((a, b) => Number(a.stale) - Number(b.stale) || a.day.localeCompare(b.day) || derived(a.kind) - derived(b.kind) || a.kind.localeCompare(b.kind));
    // 原始表、彙總表各自的上限
    const left = [MAX_FILES_PER_TICK, MAX_DERIVED_FILES_PER_TICK];
    const todo: typeof pending = [];
    for (const p of pending) {
      const i = derived(p.kind);
      if ((this.nextTry.get(key(p.kind, p.day)) ?? 0) > now || left[i]! <= 0) continue;
      left[i]!--;
      todo.push(p);
    }
    let diskLow = false;
    try {
      for (const [i, p] of todo.entries()) {
        if (signal.aborted) break;
        // 剩餘空間:暫存(WSL 磁碟,和 ClickHouse 同一顆)與 NAS(和其他服務共用)都要有餘裕
        const free = Math.min(await this.free(this.o.staging), await this.free(this.o.dir));
        if (free < MIN_FREE_BYTES) {
          diskLow = true;
          this.fail('剩餘空間', new Error(`暫存或 NAS 剩餘空間不足 ${Math.round(MIN_FREE_BYTES / 1024 ** 3)} GB,不歸檔`));
          break;
        }
        if (i > 0) await sleep(this.d.pauseMs ?? PAUSE_MS, signal);
        const owner = `archive:${key(p.kind, p.day)}:${randomUUID()}`;
        if (!(await this.acquire(owner, signal))) {
          // 冷明細查詢佔著鎖:這一輪先停,下一輪(10 分鐘後)再試(預約保留,netops-api 不接新的冷查詢)
          this.d.log('info', '冷查詢鎖忙碌,歸檔延到下一輪');
          break;
        }
        try {
          const r = await this.withRefresh(owner, (s) => this.archiveOne(p.kind, p.day, AbortSignal.any([signal, s])));
          this.nextTry.delete(key(p.kind, p.day));
          this.redo.delete(key(p.kind, p.day));
          this.status.archived++;
          if (!this.status.lastOk[p.kind] || p.day > this.status.lastOk[p.kind]!) this.status.lastOk[p.kind] = p.day;
          this.status.late = this.status.late.filter((k) => k !== key(p.kind, p.day));
          this.d.log('info', p.stale ? '重新歸檔完成(來源列數有變)' : '歸檔完成', { kind: p.kind, day: p.day, rows: r.rows, bytes: r.bytes });
        } catch (e) {
          // 關機中止:不算失敗(下次啟動再做),不寫 failed
          if (signal.aborted) break;
          // 保留既有歸檔(寫入前檢查):不算失敗、不改 manifest,只記一次 warn,1 小時後再看
          if (e instanceof ArchiveKeptError) {
            this.redo.delete(key(p.kind, p.day));
            this.nextTry.set(key(p.kind, p.day), this.now() + RETRY_MS);
            // 保留既有歸檔也算這一天已處理:清掉逾期告警(Gemini 複審 note 1407);讀不到既有檔時仍待處理,不清
            if (e.reason !== 'unreadable') this.status.late = this.status.late.filter((k) => k !== key(p.kind, p.day));
            this.logKept(p.kind, p.day, e.reason, e.rows, e.src);
            continue;
          }
          failed = true;
          this.nextTry.set(key(p.kind, p.day), this.now() + RETRY_MS);
          this.fail(`歸檔 ${p.kind} ${p.day}`, e);
          this.d.log('warn', '歸檔失敗,1 小時後重試', { kind: p.kind, day: p.day, error: String((e as Error)?.message ?? e).slice(0, 300) });
          // 重新歸檔失敗時正式檔沒有動,保留原本的 ok 紀錄
          if (!p.stale)
            await this.d.ch
              .writeManifest([{ day: p.day, kind: p.kind, status: 'failed', rows: 0, bytes: 0, sha256: '', path: archiveRelPath(p.kind, p.day), error: brief(e), updatedAt: this.stamp(p.kind, p.day) }])
              .catch(() => undefined);
        } finally {
          await this.d.lock.release(owner);
        }
      }
    } finally {
      await this.d.lock.unreserve().catch(() => undefined);
    }

    try {
      await this.retention(today);
    } catch (e) {
      failed = true;
      this.fail('保留期限清理', e);
    }
    this.status.state = this.status.late.length ? 'late' : diskLow ? 'disk-low' : failed ? 'failing' : 'ok';
    // 全部正常時清掉上次的錯誤(心跳不留舊錯誤;code review #6)
    if (this.status.state === 'ok') this.status.lastError = null;
  }

  private async free(dir: string): Promise<number> {
    try {
      return await (this.d.freeBytes ?? defaultFreeBytes)(dir);
    } catch {
      // 查不到(例如平台不支援)時不擋歸檔
      return Number.POSITIVE_INFINITY;
    }
  }

  private async acquire(owner: string, signal: AbortSignal): Promise<boolean> {
    // 等待時間用實際時間(this.now 可能是測試注入的固定時間)
    const until = Date.now() + (this.d.lockWaitMs ?? LOCK_WAIT_MS);
    // 預約:netops-api 看到就不接新的冷明細(已在跑的跑完),歸檔不會一直排不到(資安審查 M1)
    await this.d.lock.reserve(RESERVE_MS).catch(() => undefined);
    for (;;) {
      try {
        if (await this.d.lock.acquire(owner, { ignoreReservation: true })) return true;
      } catch (e) {
        this.fail('冷查詢鎖', e);
      }
      if (Date.now() >= until || signal.aborted) return false;
      await new Promise((r) => setTimeout(r, Math.min(5_000, this.d.lockWaitMs ?? 5_000)));
    }
  }

  /** 執行期間每 30 秒延長鎖;鎖被別人拿走(過期),或延長一直失敗(Redis 斷線)到鎖可能已過期時,中止這次歸檔 */
  private async withRefresh<T>(owner: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const lost = new AbortController();
    let lastOk = Date.now();
    const timer = setInterval(() => {
      this.d.lock
        .refresh(owner)
        .then((ok) => {
          if (ok) lastOk = Date.now();
          else lost.abort(new Error('冷查詢鎖已過期'));
        })
        .catch(() => {
          if (Date.now() - lastOk >= LOCK_LOST_MS) lost.abort(new Error('冷查詢鎖無法延長(Redis 無法連線)'));
        });
    }, LOCK_REFRESH_MS);
    timer.unref();
    try {
      return await run(lost.signal);
    } finally {
      clearInterval(timer);
    }
  }

  /** 歸檔一個檔(類型 × 一天);成功寫 manifest ok */
  async archiveOne(kind: ArchiveKind, day: string, signal: AbortSignal): Promise<ManifestEntry> {
    if (!isDay(day)) throw new Error('日期格式錯誤');
    const name = archiveFileName(kind, day);
    const local = path.join(this.o.staging, `${name}.part`);
    const yearDir = path.join(this.o.dir, day.slice(0, 4));
    const tmp = path.join(yearDir, `${name}.tmp`);
    const final = path.join(yearDir, name);
    // 寫入前的最後防線(MR !205):NAS 已有正式檔時,和核對階段同一個規則(keepReason)再判斷一次,
    // 不論從哪條路徑進來(redo、manifest 失敗 / 找不到)都不用較少的資料覆寫;既有檔讀不到時照常歸檔
    /** 既有正式檔的列數(沒有既有檔為 null);改名前再用同一規則判斷一次 */
    let existing: number | null = null;
    if (await exists(final)) {
      const src = await this.d.ch.countDay(kind, day);
      try {
        existing = await this.d.cold.parquetCount(kind, day, false);
      } catch {
        // 檔案在、列數讀不到:不當成「沒有既有檔」放行覆寫(fail safe);只有檔案確實不存在才照常歸檔
        throw new ArchiveKeptError('unreadable', -1, src);
      }
      const keep = keepReason(src, existing, ageDays(day, taipeiDay(this.now())), this.ttlOf(kind));
      if (keep) throw new ArchiveKeptError(keep, existing, src);
    }
    const ageNow = () => ageDays(day, taipeiDay(this.now()));
    await mkdir(this.o.staging, { recursive: true });
    try {
      // 1) 匯出到本機暫存,同時算雜湊
      const hash = createHash('sha256');
      const max = this.o.maxBytes;
      let bytes = 0;
      const body = await this.d.ch.exportParquet(kind, day, signal);
      await pipeline(
        Readable.fromWeb(body as WebReadableStream<Uint8Array>),
        new Transform({
          transform(c: Buffer, _e, cb) {
            bytes += c.length;
            // 單一檔案上限:流量暴增時不塞滿暫存與 NAS(資安審查 M2)
            if (bytes > max) return cb(new Error(`Parquet 超過上限 ${Math.round(max / 1024 ** 2)} MB`));
            hash.update(c);
            cb(null, c);
          },
        }),
        createWriteStream(local),
        { signal },
      );
      const sha = hash.digest('hex');
      const { size } = await stat(local);
      // 2) 搬到 NAS 的 .tmp(先刪再以 wx 建立:不跟隨既有的 symlink,資安審查 L2),重讀比對雜湊
      await mkdir(yearDir, { recursive: true });
      await rm(tmp, { force: true });
      await pipeline(createReadStream(local), createWriteStream(tmp, { flags: 'wx' }), { signal });
      if ((await sha256File(tmp)) !== sha) throw new Error('NAS 檔案雜湊和匯出時不一致');
      // 3) 列數核對:串流中途失敗時 HTTP 可能已回 200、檔案被截斷;ClickHouse 從唯讀掛載讀回 .tmp(壞檔會解析失敗)
      const expected = await this.d.ch.countDay(kind, day);
      const actual = await this.d.cold.parquetCount(kind, day, true);
      if (expected !== actual) throw new Error(`列數不一致:來源 ${expected}、Parquet ${actual}`);
      // 匯出期間來源可能又被 TTL 刪掉一部分:改名前用剛核對的列數再判斷一次(資安審查 L3,不多查詢)
      if (existing !== null) {
        const keep = keepReason(expected, existing, ageNow(), this.ttlOf(kind));
        if (keep) throw new ArchiveKeptError(keep, existing, expected);
      }
      // 鎖已遺失(或關機)時不覆蓋正式檔:netops-api 可能正在讀
      signal.throwIfAborted();
      // 4) 改名成正式檔(重新歸檔時覆蓋舊檔)、寫 .sha256、記 manifest;改名後任何一步失敗,下一輪強制重做
      await rename(tmp, final);
      try {
        await rm(`${final}.sha256`, { force: true });
        await writeFile(`${final}.sha256`, `${sha}  ${name}\n`, { flag: 'wx' });
        const entry: ManifestEntry = { day, kind, status: 'ok', rows: expected, bytes: size, sha256: sha, path: archiveRelPath(kind, day), error: '', updatedAt: this.stamp(kind, day) };
        await this.d.ch.writeManifest([entry]);
        return entry;
      } catch (e) {
        this.redo.add(key(kind, day));
        throw e;
      }
    } finally {
      await rm(local, { force: true });
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /** 保留期限:每天一次,刪除 keepDays 天前的檔(只刪本系統檔名),manifest 記 expired */
  async retention(today: string): Promise<void> {
    if (this.o.keepDays <= 0 || this.retentionDay === today) return;
    const cutoff = addDays(today, -this.o.keepDays);
    const expired: ManifestEntry[] = [];
    let errors = 0;
    for (const year of await readdir(this.o.dir, { withFileTypes: true })) {
      // 只看真的目錄(不跟隨 symlink;資安審查 L2)
      if (!year.isDirectory() || !/^\d{4}$/.test(year.name) || year.name > cutoff.slice(0, 4)) continue;
      const yd = path.join(this.o.dir, year.name);
      if (!(await lstat(yd)).isDirectory()) continue;
      for (const ent of await readdir(yd, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const p = parseArchiveName(ent.name);
        if (!p || p.day >= cutoff) continue;
        try {
          await rm(path.join(yd, ent.name), { force: true });
        } catch {
          // 單一檔案刪不掉不中斷整輪
          errors++;
          continue;
        }
        if (p.ext === '') expired.push({ day: p.day, kind: p.kind, status: 'expired', rows: 0, bytes: 0, sha256: '', path: archiveRelPath(p.kind, p.day), error: '', updatedAt: this.stamp(p.kind, p.day) });
      }
    }
    if (errors) this.d.log('warn', '保留期限清理有檔案刪不掉', { errors });
    if (expired.length) {
      await this.d.ch.writeManifest(expired);
      this.d.log('info', '刪除超過保留期限的歸檔', { files: expired.length, before: cutoff });
    }
    this.retentionDay = today;
  }
}

/** 心跳欄位(netops:ingest:heartbeat;和寫入管線同一個 Hash)。AD 的 Archiver 用 prefix 'adArchive'(AD-1),欄位不和 PA 重疊 */
export function archiveHeartbeatFields(a: Archiver | null, prefix = 'archive'): Record<string, string> {
  if (!a) return { [`${prefix}State`]: 'disabled' };
  const s = a.status;
  const f: Record<string, string> = {
    [`${prefix}State`]: s.state,
    [`${prefix}Late`]: s.late.slice(0, LATE_SHOW).join(','),
    [`${prefix}LateCount`]: String(s.late.length),
    [`${prefix}Archived`]: String(s.archived),
    [`${prefix}RunAt`]: s.lastRunAt ?? '',
  };
  for (const k of a.kinds) f[`${prefix}LastOk:${k}`] = s.lastOk[k] ?? '';
  if (s.lastError) {
    f[`${prefix}Error`] = s.lastError.message;
    f[`${prefix}ErrorAt`] = s.lastError.at;
  }
  return f;
}

/** archiveLoop 可接受的排程器介面(Archiver 與雙份 NasArchiver 共用同一排程迴圈) */
export interface ArchiveRunner {
  cleanStaging(): Promise<void>;
  tick(signal: AbortSignal): Promise<void>;
}

/**
 * 排程迴圈:啟動時清暫存、先跑一輪,之後每 10 分鐘。多個 Archiver(PA、AD、NAS)在同一個迴圈依序執行:
 * 共用暫存目錄與冷查詢鎖,不同時匯出(暫存只在開始時清一次,不會刪到另一個正在寫的檔)
 */
export async function archiveLoop(archivers: ArchiveRunner | readonly ArchiveRunner[], signal: AbortSignal, log: ArchiveDeps['log'], tickMs = ARCHIVE_TICK_MS): Promise<void> {
  const list: readonly ArchiveRunner[] = Array.isArray(archivers) ? archivers : [archivers as ArchiveRunner];
  for (const a of list)
    try {
      await a.cleanStaging();
    } catch (e) {
      log('warn', '清理歸檔暫存失敗', { error: brief(e) });
    }
  while (!signal.aborted) {
    for (const a of list) {
      if (signal.aborted) break;
      try {
        await a.tick(signal);
      } catch (e) {
        log('warn', '歸檔排程發生非預期錯誤', { error: brief(e) });
      }
    }
    await new Promise<void>((r) => {
      const t = setTimeout(r, tickMs);
      signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
    });
  }
}
