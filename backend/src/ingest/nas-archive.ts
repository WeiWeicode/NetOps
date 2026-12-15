/**
 * 群暉 NAS Syslog 每日雙份 Parquet 冷歸檔(NS-7;NQ4、NQ10、NQ21、docs/NAS-SYSLOG-PLAN.md §4.3):
 *   - 範圍:nas_events 全部;nas_file_ops 只歸檔敏感共用資料夾明細(sensitive = 1,清單為空時 0 筆正確記進 manifest status='ok',不當失敗)。
 *   - 兩份(NQ10,需求方 2026-12-15):
 *     1) 主機本機 WSL 目錄(/srv/giga-netops/{env}/nas-archive → 容器 /archive-nas-local)是**主要一份**:
 *        匯出到本機暫存算 SHA-256 → 寫入本機 .tmp → 重讀核對雜湊 → ClickHouse netops_cold 讀回核對列數 → 改名正式檔、寫 .sha256、記 manifest ok。
 *        本機寫入失敗才算歸檔失敗。
 *     2) NAS 副本(/mnt/nas-docker/giga-netops/{env}/nas-archive → 容器 /archive-nas)是**次要副本**:
 *        本機主要一份完成後,複製到 NAS .tmp → 重讀核對雜湊 → 改名正式檔、寫 .sha256。
 *        標記檔 .giga-netops-archive 不存在 = NAS 未掛載 → 不寫入、狀態 nas-missing。
 *        **NAS 複製失敗只記錄(manifest error = 'nasCopy: failed: ...' 或 'nasCopy: nas-missing',status 維持 'ok')、每小時重試、心跳告警,
 *        絕不影響或刪除本機那份**。
 *   - 共用冷查詢鎖(netops:cold:lock)與暫存目錄。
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
  archiveFileName,
  archiveRelPath,
  isDay,
  NAS_ARCHIVE_KIND_LIST,
  parseArchiveName,
  taipeiDay,
  type ArchiveWriterClient,
  type ColdFileClient,
  type ManifestEntry,
  type NasArchiveKind,
} from '../infra/clickhouse/archive.js';
import type { ColdLock } from '../infra/redis/cold-lock.js';
import {
  ARCHIVE_MARKER,
  ARCHIVE_START_MINUTES,
  ArchiveKeptError,
  brief,
  keepReason,
  MIN_FREE_BYTES,
  type ArchiveDeps,
  type ArchiveRunner,
  type KeepReason,
} from './archive.js';

const DAY_MS = 86_400_000;
const TZ_MS = 8 * 3600_000;
const RETRY_MS = 3600_000;
const RECHECK_MS = 3600_000;
const LOCK_WAIT_MS = 60_000;
const LOCK_REFRESH_MS = 30_000;
const LOCK_LOST_MS = 90_000;
const RESERVE_MS = 20 * 60_000;
const MAX_FILES_PER_TICK = 6;
const PAUSE_MS = 5_000;
const RECHECK_DAYS = 7;
const LATE_SHOW = 10;
/** S3: keepDays=0(正式區不刪)時,NAS 副本重試掃描 manifest 的最大回溯天數(涵蓋 1 年歸檔期) */
const MAX_NAS_COPY_RETRY_DAYS = 366;
const STAGING_RE = /^(nas_events|nas_file_ops)_[\d-]+\.parquet(\.part)?$/;

/** manifest.error 標記 NAS 副本狀態的前綴(status 保持 ok 代表本機主要一份安全完成) */
export const NAS_COPY_FAILED_PREFIX = 'nasCopy: failed';
export const NAS_COPY_MISSING_TAG = 'nasCopy: nas-missing';
export const NAS_COPY_PENDING_TAG = 'nasCopy: pending';

export interface NasArchiveOptions {
  /** 本機主要歸檔目錄(容器內 /archive-nas-local,掛載 /srv/giga-netops/{env}/nas-archive) */
  localDir: string;
  /** NAS 副本歸檔目錄(容器內 /archive-nas,掛載 /mnt/nas-docker/giga-netops/{env}/nas-archive) */
  nasDir: string;
  /** 本機匯出暫存目錄 */
  staging: string;
  /** 保留天數(0 = 不刪;測試區 14;正式區 0 或 >= 366) */
  keepDays: number;
  /** 逾期告警天數 */
  alertDays: number;
  /** 各表保留天數(重試範圍) */
  ttlDays: Record<NasArchiveKind, number>;
  /** 單檔上限位元組 */
  maxBytes: number;
}

export type NasPrimaryArchiveState = 'starting' | 'ok' | 'late' | 'local-missing' | 'disk-low' | 'failing';
export type NasCopyState = 'ok' | 'nas-missing' | 'failed' | 'pending';

export interface NasArchiveStatus {
  state: NasPrimaryArchiveState;
  nasCopyState: NasCopyState;
  nasCopyPending: number;
  nasCopyError: { message: string; at: string } | null;
  late: string[];
  lastOk: Partial<Record<NasArchiveKind, string>>;
  lastError: { message: string; at: string } | null;
  lastRunAt: string | null;
  archived: number;
}

export interface NasArchiveOneResult {
  entry: ManifestEntry;
  nasCopy: 'ok' | 'skipped-empty' | 'nas-missing' | 'failed';
  nasCopyError?: string;
}

const key = (kind: NasArchiveKind, day: string) => `${kind}:${day}`;
const minutesOfDay = (ms: number) => Math.floor(((ms + TZ_MS) % DAY_MS) / 60_000);
const ageDays = (day: string, today: string) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    if (signal.aborted || ms <= 0) return r();
    const t = setTimeout(r, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
  });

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

async function defaultFreeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

export interface NasArchiveDeps extends ArchiveDeps {
  /** 測試可注入覆寫 NAS 副本核對用的雜湊函式(模擬 NAS 寫入損壞 / 雜湊不符) */
  nasSha256File?: (p: string) => Promise<string>;
}

export class NasArchiver implements ArchiveRunner {
  readonly status: NasArchiveStatus = {
    state: 'starting',
    nasCopyState: 'ok',
    nasCopyPending: 0,
    nasCopyError: null,
    late: [],
    lastOk: {},
    lastError: null,
    lastRunAt: null,
    archived: 0,
  };
  readonly kinds: readonly NasArchiveKind[] = NAS_ARCHIVE_KIND_LIST as readonly NasArchiveKind[];
  private readonly nextTry = new Map<string, number>();
  private readonly nextNasCopyTry = new Map<string, number>();
  private readonly lateLogged = new Set<string>();
  private readonly keepLogged = new Set<string>();
  private readonly redo = new Set<string>();
  private readonly stamps = new Map<string, number>();
  private lastRecheck = 0;
  private retentionDay = '';
  private readonly now: () => number;

  constructor(
    private readonly d: NasArchiveDeps,
    private readonly o: NasArchiveOptions,
  ) {
    this.now = d.now ?? Date.now;
  }

  private seen(entries: readonly ManifestEntry[]) {
    for (const e of entries) {
      if (e.kind !== 'nas_events' && e.kind !== 'nas_file_ops') continue;
      this.stamps.set(key(e.kind, e.day), Math.max(this.stamps.get(key(e.kind, e.day)) ?? 0, e.updatedAt));
    }
  }

  private stamp(kind: NasArchiveKind, day: string): number {
    const t = Math.max(this.now(), (this.stamps.get(key(kind, day)) ?? 0) + 1);
    this.stamps.set(key(kind, day), t);
    return t;
  }

  private failPrimary(where: string, e: unknown) {
    this.status.lastError = { message: `${where}:${brief(e)}`, at: new Date(this.now()).toISOString() };
  }

  private failNasCopy(where: string, e: unknown) {
    this.status.nasCopyError = { message: `${where}:${brief(e)}`, at: new Date(this.now()).toISOString() };
  }

  private logKept(kind: NasArchiveKind, day: string, reason: KeepReason, rows: number, src: number) {
    if (reason !== 'unreadable') {
      if (this.keepLogged.has(key(kind, day))) return;
      this.keepLogged.add(key(kind, day));
    }
    this.d.log('warn', '保留既有 NAS 歸檔,不覆寫', { item: key(kind, day), reason, rows, src });
  }

  async cleanStaging(): Promise<void> {
    await mkdir(this.o.staging, { recursive: true });
    for (const name of await readdir(this.o.staging)) {
      if (STAGING_RE.test(name)) await rm(path.join(this.o.staging, name), { force: true });
    }
  }

  /**
   * 將已完成驗證的本機主要檔案複製到 NAS 副本(NQ10):
   *   - 絕不拋出例外影響本機主要歸檔;絕不刪除本機檔案。
   *   - 失敗或標記檔不存在時記錄 manifest error ('nasCopy: ...', status 維持 'ok') 並排程 1 小時後重試。
   */
  async copyOneToNas(entry: ManifestEntry, signal: AbortSignal): Promise<'ok' | 'skipped-empty' | 'nas-missing' | 'failed'> {
    const kind = entry.kind as NasArchiveKind;
    const day = entry.day;
    if (entry.rows === 0 || !entry.path || !entry.sha256) {
      this.nextNasCopyTry.delete(key(kind, day));
      return 'skipped-empty';
    }

    const name = archiveFileName(kind, day);
    const localFinal = path.join(this.o.localDir, day.slice(0, 4), name);
    const nasYearDir = path.join(this.o.nasDir, day.slice(0, 4));
    const nasTmp = path.join(nasYearDir, `${name}.tmp`);
    const nasFinal = path.join(nasYearDir, name);

    if (!(await exists(path.join(this.o.nasDir, ARCHIVE_MARKER)))) {
      this.nextNasCopyTry.set(key(kind, day), this.now() + RETRY_MS);
      this.failNasCopy('NAS', new Error(`找不到標記檔 ${ARCHIVE_MARKER}(NAS 未掛載),保留本機主要歸檔`));
      await this.d.ch
        .writeManifest([{ ...entry, status: 'ok', error: NAS_COPY_MISSING_TAG, updatedAt: this.stamp(kind, day) }])
        .catch(() => undefined);
      return 'nas-missing';
    }

    try {
      const nasFree = await this.free(this.o.nasDir);
      if (nasFree < MIN_FREE_BYTES) {
        throw new Error(`NAS 剩餘空間不足 ${Math.round(MIN_FREE_BYTES / 1024 ** 3)} GB`);
      }
      if (!(await exists(localFinal))) {
        throw new Error('找不到本機主要歸檔檔');
      }
      await mkdir(nasYearDir, { recursive: true });
      await rm(nasTmp, { force: true });
      await pipeline(createReadStream(localFinal), createWriteStream(nasTmp, { flags: 'wx' }), { signal });
      const nasSha = await (this.d.nasSha256File ?? sha256File)(nasTmp);
      if (nasSha !== entry.sha256) {
        throw new Error('NAS 副本雜湊與本機主要檔案不一致');
      }
      signal.throwIfAborted();
      await rename(nasTmp, nasFinal);
      await rm(`${nasFinal}.sha256`, { force: true });
      await writeFile(`${nasFinal}.sha256`, `${entry.sha256}  ${name}\n`, { flag: 'wx' });
      this.nextNasCopyTry.delete(key(kind, day));
      await this.d.ch
        .writeManifest([{ ...entry, status: 'ok', error: '', updatedAt: this.stamp(kind, day) }])
        .catch(() => undefined);
      return 'ok';
    } catch (e) {
      await rm(nasTmp, { force: true }).catch(() => undefined);
      if (signal.aborted) return 'failed';
      this.nextNasCopyTry.set(key(kind, day), this.now() + RETRY_MS);
      const errMsg = `${NAS_COPY_FAILED_PREFIX}: ${brief(e)}`.slice(0, 200);
      this.failNasCopy(`NAS 副本 ${kind} ${day}`, e);
      this.d.log('warn', 'NAS 冷歸檔副本複製失敗(本機主要一份完好,1 小時後重試)', { kind, day, error: brief(e) });
      await this.d.ch
        .writeManifest([{ ...entry, status: 'ok', error: errMsg, updatedAt: this.stamp(kind, day) }])
        .catch(() => undefined);
      return 'failed';
    }
  }

  /**
   * 歸檔單一 (kind, day):先寫本機主要一份並驗證雜湊與列數,再複製到 NAS 一份。
   * 本機失敗拋例外;NAS 失敗只記錄在回傳結果與 manifest,不拋例外也不刪本機。
   */
  async archiveOne(kind: NasArchiveKind, day: string, signal: AbortSignal): Promise<NasArchiveOneResult> {
    if (!isDay(day)) throw new Error('日期格式錯誤');
    const name = archiveFileName(kind, day);
    const stagingFile = path.join(this.o.staging, `${name}.part`);
    const localYearDir = path.join(this.o.localDir, day.slice(0, 4));
    const localTmp = path.join(localYearDir, `${name}.tmp`);
    const localFinal = path.join(localYearDir, name);

    const ttl = this.o.ttlDays[kind];
    const ageNow = () => ageDays(day, taipeiDay(this.now()));

    let existing: number | null = null;
    if (await exists(localFinal)) {
      const src = await this.d.ch.countDay(kind, day);
      try {
        existing = await this.d.cold.parquetCount(kind, day, false);
      } catch {
        throw new ArchiveKeptError('unreadable', -1, src);
      }
      const keep = keepReason(src, existing, ageNow(), ttl);
      if (keep) throw new ArchiveKeptError(keep, existing, src);
    }

    // NQ4: nas_file_ops 只歸檔敏感資料夾明細;清單為空或當日 0 筆時不建檔,仍正確記進 manifest status='ok'
    if (kind === 'nas_file_ops') {
      const expectedCount = await this.d.ch.countDay(kind, day);
      if (expectedCount === 0) {
        const entry: ManifestEntry = {
          day,
          kind,
          status: 'ok',
          rows: 0,
          bytes: 0,
          sha256: '',
          path: '',
          error: '',
          updatedAt: this.stamp(kind, day),
        };
        await this.d.ch.writeManifest([entry]);
        return { entry, nasCopy: 'skipped-empty' };
      }
    }

    await mkdir(this.o.staging, { recursive: true });
    let primaryEntry: ManifestEntry;
    try {
      // 1) 匯出到本機暫存並算 SHA-256
      const hash = createHash('sha256');
      const max = this.o.maxBytes;
      let bytes = 0;
      const body = await this.d.ch.exportParquet(kind, day, signal);
      await pipeline(
        Readable.fromWeb(body as WebReadableStream<Uint8Array>),
        new Transform({
          transform(c: Buffer, _e, cb) {
            bytes += c.length;
            if (bytes > max) return cb(new Error(`Parquet 超過上限 ${Math.round(max / 1024 ** 2)} MB`));
            hash.update(c);
            cb(null, c);
          },
        }),
        createWriteStream(stagingFile),
        { signal },
      );
      const sha = hash.digest('hex');
      const { size } = await stat(stagingFile);

      // 2) 搬到本機主要目錄 .tmp(wx 不跟隨 symlink),重讀核對雜湊
      await mkdir(localYearDir, { recursive: true });
      await rm(localTmp, { force: true });
      await pipeline(createReadStream(stagingFile), createWriteStream(localTmp, { flags: 'wx' }), { signal });
      if ((await sha256File(localTmp)) !== sha) throw new Error('本機主要歸檔雜湊與匯出時不一致');

      // 3) ClickHouse netops_cold 從唯讀掛載讀回本機 .tmp 核對列數
      const expected = await this.d.ch.countDay(kind, day);
      const actual = await this.d.cold.parquetCount(kind, day, true);
      if (expected !== actual) throw new Error(`列數不一致:來源 ${expected}、Parquet ${actual}`);
      if (existing !== null) {
        const keep = keepReason(expected, existing, ageNow(), ttl);
        if (keep) throw new ArchiveKeptError(keep, existing, expected);
      }
      signal.throwIfAborted();

      // 4) 本機主要檔改名生效、寫 .sha256、記 manifest(標記 nasCopy: pending 待複製)
      await rename(localTmp, localFinal);
      try {
        await rm(`${localFinal}.sha256`, { force: true });
        await writeFile(`${localFinal}.sha256`, `${sha}  ${name}\n`, { flag: 'wx' });
        primaryEntry = {
          day,
          kind,
          status: 'ok',
          rows: expected,
          bytes: size,
          sha256: sha,
          path: archiveRelPath(kind, day),
          error: expected > 0 ? NAS_COPY_PENDING_TAG : '',
          updatedAt: this.stamp(kind, day),
        };
        await this.d.ch.writeManifest([primaryEntry]);
      } catch (e) {
        this.redo.add(key(kind, day));
        throw e;
      }
    } finally {
      await rm(stagingFile, { force: true });
      await rm(localTmp, { force: true }).catch(() => undefined);
    }

    // 5) 複製到 NAS 副本(NQ10:失敗不影響本機那份)
    const nasCopy = await this.copyOneToNas(primaryEntry, signal);
    const finalEntry: ManifestEntry =
      nasCopy === 'ok' || nasCopy === 'skipped-empty'
        ? { ...primaryEntry, error: '' }
        : nasCopy === 'nas-missing'
          ? { ...primaryEntry, error: NAS_COPY_MISSING_TAG }
          : { ...primaryEntry, error: this.status.nasCopyError?.message ? `${NAS_COPY_FAILED_PREFIX}: ${this.status.nasCopyError.message}` : NAS_COPY_FAILED_PREFIX };

    return {
      entry: finalEntry,
      nasCopy,
      ...(nasCopy === 'failed' ? { nasCopyError: this.status.nasCopyError?.message } : {}),
    };
  }

  /** 一輪排程:規劃本機歸檔 → 執行本機 + NAS 雙份歸檔 → 重試待複製的 NAS 副本 → 保留期限清理 */
  async tick(signal: AbortSignal): Promise<void> {
    const now = this.now();
    const today = taipeiDay(now);
    const newest = addDays(today, minutesOfDay(now) >= ARCHIVE_START_MINUTES ? -1 : -2);
    this.status.lastRunAt = new Date(now).toISOString();
    let primaryFailed = false;

    const pendingPrimary: { kind: NasArchiveKind; day: string; stale: boolean }[] = [];
    const pendingNasCopies: ManifestEntry[] = [];
    const late: string[] = [];
    const recheck = now - this.lastRecheck >= RECHECK_MS;

    try {
      for (const kind of this.kinds) {
        const ttl = this.o.ttlDays[kind];
        // 原始表裡還完整的最早一天(同 archive.ts;ttl_only_drop_parts=1 以 part 為單位提前刪除,因此保留天數須 >= 2 才能確保 02:30 完整歸檔昨日)
        const primaryOldest = addDays(today, -(ttl - 1));
        // S3: NAS 副本重試改依歸檔保留天數(keepDays;0=不刪時最多回溯 366 天)掃描 manifest,
        //     即使該日已超過 ClickHouse 保留天數(例如測試區 nas_file_ops 2 天),只要本機主要檔還在就會持續補複製到 NAS
        const copyWindowDays = this.o.keepDays > 0 ? Math.min(this.o.keepDays, MAX_NAS_COPY_RETRY_DAYS) : MAX_NAS_COPY_RETRY_DAYS;
        const copyOldest = addDays(today, -Math.max(1, copyWindowDays));
        const scanOldest = copyOldest < primaryOldest ? copyOldest : primaryOldest;
        if (scanOldest > newest) continue;

        const scanDays: string[] = [];
        for (let d = scanOldest; d <= newest; d = addDays(d, 1)) scanDays.push(d);
        const rows = (await this.d.ch.manifest(scanDays)).filter((e) => e.kind === kind);
        this.seen(rows);
        const manifest = new Map(rows.map((e) => [e.day, e]));

        const recheckFrom = [primaryOldest, addDays(newest, -(RECHECK_DAYS - 1))].sort().at(-1)!;
        const counts = recheck && primaryOldest <= newest ? await this.d.ch.countDays(kind, recheckFrom, newest) : null;

        for (const day of scanDays) {
          const e = manifest.get(day);
          if (e?.status === 'expired') continue;
          const inPrimaryWindow = day >= primaryOldest;

          if (e?.status === 'ok') {
            this.status.lastOk[kind] = !this.status.lastOk[kind] || day > this.status.lastOk[kind]! ? day : this.status.lastOk[kind];
            if (inPrimaryWindow) {
              const src = counts && day >= recheckFrom ? (counts.get(day) ?? 0) : null;
              const keep = src === null ? null : keepReason(src, e.rows, ageDays(day, today), ttl);
              if (keep) {
                this.logKept(kind, day, keep, e.rows, src!);
              } else if (this.redo.has(key(kind, day)) || (src !== null && src !== e.rows)) {
                pendingPrimary.push({ kind, day, stale: true });
                continue;
              }
            }
            // 本機主要一份已 ok,檢查 NAS 副本是否待補 / 待重試(整個歸檔保留期內皆重試;S3)
            if (e.rows > 0 && e.error.startsWith('nasCopy:')) {
              pendingNasCopies.push(e);
            }
            continue;
          }
          if (!inPrimaryWindow) continue;
          pendingPrimary.push({ kind, day, stale: false });
          if (ageDays(day, today) >= this.o.alertDays) late.push(key(kind, day));
        }
      }
      if (recheck) this.lastRecheck = now;
    } catch (e) {
      this.failPrimary('讀取歸檔紀錄', e);
      this.status.state = 'failing';
      return;
    }

    this.status.late = late;
    for (const k of late) {
      if (!this.lateLogged.has(k)) {
        this.lateLogged.add(k);
        this.d.log('error', 'NAS 冷歸檔逾期未成功(資料被 ClickHouse TTL 刪除前要處理)', { item: k });
      }
    }

    if (!(await exists(path.join(this.o.localDir, ARCHIVE_MARKER)))) {
      this.status.state = 'local-missing';
      this.failPrimary('本機歸檔目錄', new Error(`找不到標記檔 ${ARCHIVE_MARKER}(請執行 sudo sh deploy/host2-setup-pa-archive.sh nas)`));
      return;
    }

    pendingPrimary.sort((a, b) => Number(a.stale) - Number(b.stale) || a.day.localeCompare(b.day) || a.kind.localeCompare(b.kind));
    const todo: typeof pendingPrimary = [];
    for (const p of pendingPrimary) {
      if ((this.nextTry.get(key(p.kind, p.day)) ?? 0) > now || todo.length >= MAX_FILES_PER_TICK) continue;
      todo.push(p);
    }

    let diskLow = false;
    let nasMissing = false;
    let nasCopyFailed = false;
    let nasCopyPending = 0;

    try {
      for (const [i, p] of todo.entries()) {
        if (signal.aborted) break;
        const free = Math.min(await this.free(this.o.staging), await this.free(this.o.localDir));
        if (free < MIN_FREE_BYTES) {
          diskLow = true;
          this.failPrimary('剩餘空間', new Error(`暫存或本機歸檔剩餘空間不足 ${Math.round(MIN_FREE_BYTES / 1024 ** 3)} GB,不歸檔`));
          break;
        }
        if (i > 0) await sleep(this.d.pauseMs ?? PAUSE_MS, signal);
        const owner = `nas-archive:${key(p.kind, p.day)}:${randomUUID()}`;
        if (!(await this.acquire(owner, signal))) {
          this.d.log('info', '冷查詢鎖忙碌,NAS 歸檔延到下一輪');
          break;
        }
        try {
          const r = await this.withRefresh(owner, (s) => this.archiveOne(p.kind, p.day, AbortSignal.any([signal, s])));
          this.nextTry.delete(key(p.kind, p.day));
          this.redo.delete(key(p.kind, p.day));
          this.status.archived++;
          if (!this.status.lastOk[p.kind] || p.day > this.status.lastOk[p.kind]!) this.status.lastOk[p.kind] = p.day;
          this.status.late = this.status.late.filter((k) => k !== key(p.kind, p.day));
          if (r.nasCopy === 'nas-missing') {
            nasMissing = true;
            nasCopyPending++;
          } else if (r.nasCopy === 'failed') {
            nasCopyFailed = true;
            nasCopyPending++;
          }
          this.d.log('info', p.stale ? 'NAS 重新歸檔完成' : 'NAS 歸檔完成', {
            kind: p.kind,
            day: p.day,
            rows: r.entry.rows,
            bytes: r.entry.bytes,
            nasCopy: r.nasCopy,
          });
        } catch (e) {
          if (signal.aborted) break;
          if (e instanceof ArchiveKeptError) {
            this.redo.delete(key(p.kind, p.day));
            this.nextTry.set(key(p.kind, p.day), this.now() + RETRY_MS);
            if (e.reason !== 'unreadable') this.status.late = this.status.late.filter((k) => k !== key(p.kind, p.day));
            this.logKept(p.kind, p.day, e.reason, e.rows, e.src);
            continue;
          }
          primaryFailed = true;
          this.nextTry.set(key(p.kind, p.day), this.now() + RETRY_MS);
          this.failPrimary(`歸檔 ${p.kind} ${p.day}`, e);
          this.d.log('warn', 'NAS 本機主要歸檔失敗,1 小時後重試', { kind: p.kind, day: p.day, error: brief(e) });
          if (!p.stale) {
            await this.d.ch
              .writeManifest([
                {
                  day: p.day,
                  kind: p.kind,
                  status: 'failed',
                  rows: 0,
                  bytes: 0,
                  sha256: '',
                  path: archiveRelPath(p.kind, p.day),
                  error: brief(e),
                  updatedAt: this.stamp(p.kind, p.day),
                },
              ])
              .catch(() => undefined);
          }
        } finally {
          await this.d.lock.release(owner);
        }
      }
    } finally {
      await this.d.lock.unreserve().catch(() => undefined);
    }

    // 重試既有本機已歸檔但 NAS 副本尚未成功的項目(每小時重試,不需冷查詢鎖)
    for (const e of pendingNasCopies) {
      if (signal.aborted) break;
      const k = key(e.kind as NasArchiveKind, e.day);
      if ((this.nextNasCopyTry.get(k) ?? 0) > now) {
        nasCopyPending++;
        if (e.error === NAS_COPY_MISSING_TAG) nasMissing = true;
        else nasCopyFailed = true;
        continue;
      }
      const res = await this.copyOneToNas(e, signal);
      if (res === 'nas-missing') {
        nasMissing = true;
        nasCopyPending++;
      } else if (res === 'failed') {
        nasCopyFailed = true;
        nasCopyPending++;
      }
    }

    // 即使本輪沒有待複製項目,也檢查 NAS 標記檔讓監控提早知道 NAS 未掛載
    if (!nasMissing && !nasCopyFailed && !(await exists(path.join(this.o.nasDir, ARCHIVE_MARKER)))) {
      nasMissing = true;
      this.failNasCopy('NAS', new Error(`找不到標記檔 ${ARCHIVE_MARKER}(NAS 未掛載)`));
    }

    try {
      await this.retention(today);
    } catch (e) {
      primaryFailed = true;
      this.failPrimary('保留期限清理', e);
    }

    this.status.state = this.status.late.length ? 'late' : diskLow ? 'disk-low' : primaryFailed ? 'failing' : 'ok';
    if (this.status.state === 'ok') this.status.lastError = null;

    this.status.nasCopyPending = nasCopyPending;
    this.status.nasCopyState = nasMissing ? 'nas-missing' : nasCopyFailed ? 'failed' : nasCopyPending > 0 ? 'pending' : 'ok';
    if (this.status.nasCopyState === 'ok') this.status.nasCopyError = null;
  }

  /** 保留期限清理:先清本機主要目錄並記 expired;NAS 有掛載時同步清 NAS 副本(NAS 失敗只記 warn) */
  async retention(today: string): Promise<void> {
    if (this.o.keepDays <= 0 || this.retentionDay === today) return;
    const cutoff = addDays(today, -this.o.keepDays);
    const expired: ManifestEntry[] = [];

    const cleanDir = async (baseDir: string, recordExpired: boolean): Promise<number> => {
      let errors = 0;
      for (const year of await readdir(baseDir, { withFileTypes: true })) {
        if (!year.isDirectory() || !/^\d{4}$/.test(year.name) || year.name > cutoff.slice(0, 4)) continue;
        const yd = path.join(baseDir, year.name);
        if (!(await lstat(yd)).isDirectory()) continue;
        for (const ent of await readdir(yd, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const p = parseArchiveName(ent.name);
          if (!p || (p.kind !== 'nas_events' && p.kind !== 'nas_file_ops') || p.day >= cutoff) continue;
          try {
            await rm(path.join(yd, ent.name), { force: true });
          } catch {
            errors++;
            continue;
          }
          if (recordExpired && p.ext === '') {
            expired.push({
              day: p.day,
              kind: p.kind,
              status: 'expired',
              rows: 0,
              bytes: 0,
              sha256: '',
              path: archiveRelPath(p.kind, p.day),
              error: '',
              updatedAt: this.stamp(p.kind, p.day),
            });
          }
        }
      }
      return errors;
    };

    const localErrors = await cleanDir(this.o.localDir, true);
    if (localErrors) this.d.log('warn', 'NAS 本機歸檔保留期限清理有檔案刪不掉', { errors: localErrors });

    if (await exists(path.join(this.o.nasDir, ARCHIVE_MARKER))) {
      try {
        const nasErrors = await cleanDir(this.o.nasDir, false);
        if (nasErrors) this.d.log('warn', 'NAS 副本歸檔保留期限清理有檔案刪不掉', { errors: nasErrors });
      } catch (e) {
        this.d.log('warn', 'NAS 副本歸檔保留期限清理失敗(不影響本機)', { error: brief(e) });
      }
    }

    if (expired.length) {
      await this.d.ch.writeManifest(expired);
      this.d.log('info', '刪除超過保留期限的 NAS 歸檔', { files: expired.length, before: cutoff });
    }
    this.retentionDay = today;
  }

  private async free(dir: string): Promise<number> {
    try {
      return await (this.d.freeBytes ?? defaultFreeBytes)(dir);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  private async acquire(owner: string, signal: AbortSignal): Promise<boolean> {
    const until = Date.now() + (this.d.lockWaitMs ?? LOCK_WAIT_MS);
    await this.d.lock.reserve(RESERVE_MS).catch(() => undefined);
    for (;;) {
      try {
        if (await this.d.lock.acquire(owner, { ignoreReservation: true })) return true;
      } catch (e) {
        this.failPrimary('冷查詢鎖', e);
      }
      if (Date.now() >= until || signal.aborted) return false;
      await new Promise((r) => setTimeout(r, Math.min(5_000, this.d.lockWaitMs ?? 5_000)));
    }
  }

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
}

/** 心跳欄位(netops:ingest:heartbeat 的 nasArchive* 群組) */
export function nasArchiveHeartbeatFields(a: NasArchiver | null): Record<string, string> {
  if (!a) return { nasArchiveState: 'disabled', nasArchiveNasCopyState: 'disabled' };
  const s = a.status;
  const f: Record<string, string> = {
    nasArchiveState: s.state,
    nasArchiveNasCopyState: s.nasCopyState,
    nasArchiveNasCopyPending: String(s.nasCopyPending),
    nasArchiveLate: s.late.slice(0, LATE_SHOW).join(','),
    nasArchiveLateCount: String(s.late.length),
    nasArchiveArchived: String(s.archived),
    nasArchiveRunAt: s.lastRunAt ?? '',
  };
  for (const k of a.kinds) f[`nasArchiveLastOk:${k}`] = s.lastOk[k] ?? '';
  if (s.lastError) {
    f.nasArchiveError = s.lastError.message;
    f.nasArchiveErrorAt = s.lastError.at;
  }
  if (s.nasCopyError) {
    f.nasArchiveNasCopyError = s.nasCopyError.message;
    f.nasArchiveNasCopyErrorAt = s.nasCopyError.at;
  }
  return f;
}
