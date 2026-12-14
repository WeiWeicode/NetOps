/**
 * AD 目錄快照背景寫入工作(AO-2c;docs/AD-OBJECT-VPN-PLAN.md §5.1 規則 4–5;單一容器,AGENT.md §7.3):
 *   - 以 Redis Stream consumer group(dir-writer)讀取 netops:ad:dir
 *   - 依 runId 暫存分段;收齊全部 segmentCount 段才在單一交易內呼叫 store.applySyncBatch,成功後才 XACK
 *   - 逾時未收齊(預設 30 分鐘,可設定)整批丟棄,寫 ad_sync_run status='discarded'(含缺少的段號),成功後才 XACK
 *   - 程序重啟後先 drainPending 從未 ACK 的 pending 條目接續(沿用最早的 receivedAt 計算逾時,不因重啟重置計時器)
 *   - 日誌只記 runId、筆數與狀態,絕不印出物件內容(姓名、部門、說明、DN)
 */
import type { DirectoryStreamMessage, DirectoryStreamObject, DirectorySyncEnvelope } from '../../ad-receiver/directory-payload.js';
import type { AdDirectoryStore } from '../../infra/db/ad-directory.js';
import type { AdDirRawEntry, AdDirectoryRedis } from '../../infra/redis/ad-directory.js';
import { computeDirectoryDiff, DEFAULT_DELETE_DROP_THRESHOLD_PCT } from './core/diff.js';

export const DEFAULT_SEGMENT_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_MAX_APPLY_RETRIES = 10;
const DEFAULT_BLOCK_MS = 5_000;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;
const READ_BATCH_SIZE = 50;

export interface SafeErrorInfo {
  errName: string;
  errCode?: string;
  sqlNumber?: number;
  summary: string;
}

/** N7: 只擷取錯誤名稱、錯誤碼與 SQL Server 錯誤編號,絕不讀取或記錄 err.message(可能含資料列內容) */
export function extractSafeErrorInfo(err: unknown): SafeErrorInfo {
  const errName = err instanceof Error && err.name ? err.name : 'Error';
  const e = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const rawCode = e.code;
  const errCode = typeof rawCode === 'string' && rawCode.trim()
    ? rawCode.trim().slice(0, 40)
    : typeof rawCode === 'number' && Number.isFinite(rawCode)
      ? String(rawCode)
      : undefined;
  const orig = e.originalError && typeof e.originalError === 'object' ? (e.originalError as Record<string, unknown>) : null;
  const rawNum = typeof e.number === 'number' ? e.number : typeof orig?.number === 'number' ? orig.number : undefined;
  const sqlNumber = rawNum !== undefined && Number.isFinite(rawNum) ? rawNum : undefined;

  const parts: string[] = [errName];
  if (errCode) parts.push(`code=${errCode}`);
  if (sqlNumber !== undefined) parts.push(`sql=${sqlNumber}`);
  return {
    errName,
    ...(errCode !== undefined ? { errCode } : {}),
    ...(sqlNumber !== undefined ? { sqlNumber } : {}),
    summary: parts.join(' '),
  };
}

export interface AdDirectoryLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface AdDirectoryWriterDeps {
  redis: AdDirectoryRedis;
  store: AdDirectoryStore;
  log: AdDirectoryLogger;
  segmentTimeoutMs?: number;
  maxApplyRetries?: number;
  deleteDropThresholdPct?: number;
  blockMs?: number;
  retryBackoffMs?: number;
  now?: () => number;
}

interface StagedRun {
  runId: string;
  domain: string;
  computer: string;
  sync: DirectorySyncEnvelope;
  segments: Map<number, DirectoryStreamMessage>;
  entryIds: string[];
  firstSeenAt: number;
  nextRetryAt: number;
  /** N6 / S3: 失敗次數僅存於記憶體(程序重啟後歸零);逾時門檻仍沿用最早 receivedAt / Stream ID 計算,不因重啟重置 */
  failCount: number;
}

export interface AdDirectoryWriter {
  /** 初始化 consumer group 並讀回程序重啟前未 ACK 的 pending 分段 */
  init(): Promise<void>;
  /** 執行一輪:讀取新分段、套用收齊的 runId、清理逾時未收齊的 runId;回傳本次讀取的條目數 */
  step(blockMs?: number): Promise<number>;
  /** 僅掃描並重試已收齊或已逾時的暫存 run(供測試與背景迴圈用) */
  flush(): Promise<void>;
  /** 啟動背景迴圈(單一容器) */
  start(): void;
  /** 優雅停止背景迴圈 */
  stop(): Promise<void>;
  /** 目前暫存中尚未收齊或待重試的 runId 數量(供監控 / 測試) */
  pendingRunCount(): number;
}

function parseStreamMessage(raw: string): DirectoryStreamMessage | null {
  try {
    const v = JSON.parse(raw) as Partial<DirectoryStreamMessage>;
    if (!v || typeof v !== 'object') return null;
    if (v.schemaVersion !== 1 || typeof v.computer !== 'string' || typeof v.domain !== 'string') return null;
    if (!v.sync || typeof v.sync !== 'object' || typeof v.sync.runId !== 'string') return null;
    if (!Number.isInteger(v.sync.segment) || !Number.isInteger(v.sync.segmentCount) || v.sync.segmentCount < 1) return null;
    if (!Array.isArray(v.objects)) return null;
    return v as DirectoryStreamMessage;
  } catch {
    return null;
  }
}

function entryTimestampMs(entryId: string, receivedAt: string | undefined, fallback: number): number {
  if (receivedAt) {
    const ms = Date.parse(receivedAt);
    if (Number.isFinite(ms)) return ms;
  }
  const head = Number(entryId.split('-')[0]);
  return Number.isFinite(head) && head > 0 ? head : fallback;
}

function isComplete(run: StagedRun): boolean {
  if (run.segments.size < run.sync.segmentCount) return false;
  for (let s = 1; s <= run.sync.segmentCount; s++) {
    if (!run.segments.has(s)) return false;
  }
  return true;
}

function missingSegments(run: StagedRun): number[] {
  const out: number[] = [];
  for (let s = 1; s <= run.sync.segmentCount; s++) {
    if (!run.segments.has(s)) out.push(s);
  }
  return out;
}

export function createAdDirectoryWriter(deps: AdDirectoryWriterDeps): AdDirectoryWriter {
  const now = deps.now ?? Date.now;
  const segmentTimeoutMs = deps.segmentTimeoutMs ?? DEFAULT_SEGMENT_TIMEOUT_MS;
  const maxApplyRetries = Math.max(1, Math.trunc(deps.maxApplyRetries ?? DEFAULT_MAX_APPLY_RETRIES));
  const deleteDropThresholdPct = deps.deleteDropThresholdPct ?? DEFAULT_DELETE_DROP_THRESHOLD_PCT;
  const blockMs = deps.blockMs ?? DEFAULT_BLOCK_MS;
  const retryBackoffMs = deps.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

  const staged = new Map<string, StagedRun>();
  let initialized = false;
  let running = false;
  let stopController: AbortController | null = null;
  let loopPromise: Promise<void> | null = null;

  async function ingestEntries(entries: readonly AdDirRawEntry[]): Promise<void> {
    const t = now();
    const invalidIds: string[] = [];
    for (const e of entries) {
      if (e.data === null || e.data === '') {
        invalidIds.push(e.id);
        continue;
      }
      const msg = parseStreamMessage(e.data);
      if (!msg) {
        deps.log.warn({ streamId: e.id }, '[AD 目錄寫入] Stream 訊息格式無效,略過並 ACK');
        invalidIds.push(e.id);
        continue;
      }
      const runId = msg.sync.runId;
      const seenAt = entryTimestampMs(e.id, msg.receivedAt, t);
      let run = staged.get(runId);
      if (!run) {
        run = {
          runId,
          domain: msg.domain.toLowerCase(),
          computer: msg.computer,
          sync: msg.sync,
          segments: new Map(),
          entryIds: [],
          firstSeenAt: seenAt,
          nextRetryAt: 0,
          failCount: 0,
        };
        staged.set(runId, run);
      } else {
        if (seenAt < run.firstSeenAt) run.firstSeenAt = seenAt;
      }
      run.segments.set(msg.sync.segment, msg);
      if (!run.entryIds.includes(e.id)) run.entryIds.push(e.id);
    }
    if (invalidIds.length) {
      await deps.redis.ack(invalidIds);
    }
  }

  async function applyRun(run: StagedRun): Promise<void> {
    const t0 = now();
    // 1. 先檢查 DB 是否已套用過同 runId(跨重啟冪等)
    const already = await deps.store.getRunById(run.runId);
    if (already) {
      await deps.redis.ack(run.entryIds);
      staged.delete(run.runId);
      deps.log.info({ runId: run.runId, domain: run.domain }, '[AD 目錄寫入] runId 已存在於資料庫,冪等略過並 ACK');
      return;
    }

    // 2. 依段號順序合併全部物件
    const incomingObjects: DirectoryStreamObject[] = [];
    for (let s = 1; s <= run.sync.segmentCount; s++) {
      const seg = run.segments.get(s)!;
      for (const obj of seg.objects) incomingObjects.push(obj);
    }

    // 3. 讀取資料庫既有狀態以計算差異
    const activeObjects = await deps.store.listActiveObjectsByDomain(run.domain);
    const activeGuids = new Set(activeObjects.map((o) => o.objectGuid.toLowerCase()));
    const unknownGuids = incomingObjects
      .map((o) => o.objectGuid.toLowerCase())
      .filter((g) => !activeGuids.has(g));
    // 補查可能曾經軟刪除、本次重新出現的物件
    const restoredCandidates = unknownGuids.length ? await deps.store.listObjectsByGuids(unknownGuids) : [];
    const existingObjects = [...activeObjects, ...restoredCandidates];

    let existingMembers;
    let lastFullObjectCount: number | null = null;
    if (run.sync.kind === 'full') {
      existingMembers = await deps.store.listAllGroupMembersByDomain(run.domain);
      // MR !296 審查 M1 / N10:刪除防護基準只取最近一次 status = 'ok' 的完整快照,不查 listDomainStatuses()
      lastFullObjectCount = await deps.store.getLastOkFullRunTotal(run.domain);
    } else {
      const touchedGroups = incomingObjects
        .filter((o) => o.objectClass === 'group' && o.member !== undefined)
        .map((o) => o.objectGuid.toLowerCase());
      existingMembers = touchedGroups.length ? await deps.store.listGroupMembersByGroups(touchedGroups) : [];
    }

    // 4. 純函式計算差異與批次
    const finishedAt = new Date(now());
    const { batch, unresolvedMembers, deleteSafeguardTriggered } = computeDirectoryDiff({
      computer: run.computer,
      domain: run.domain,
      sync: run.sync,
      incomingObjects,
      existingObjects,
      existingMembers,
      lastFullObjectCount,
      deleteDropThresholdPct,
      finishedAt,
    });

    // 5. 單一交易寫入;成功後才 XACK
    const result = await deps.store.applySyncBatch(batch);
    await deps.redis.ack(run.entryIds);
    staged.delete(run.runId);

    const logMeta = {
      runId: run.runId,
      domain: run.domain,
      computer: run.computer,
      kind: run.sync.kind,
      segments: run.sync.segmentCount,
      totalObjects: incomingObjects.length,
      upserted: batch.upserts.length,
      deleted: batch.deleteGuids.length,
      changes: batch.changes.length,
      unresolvedMembers,
      skippedMembers: result.skippedMembers,
      duplicateRun: result.duplicateRun,
      status: batch.run.status,
      elapsedMs: now() - t0,
    };
    if (deleteSafeguardTriggered) {
      deps.log.warn(logMeta, '[AD 目錄寫入] 完整快照物件數減少超過門檻,已略過刪除標記');
    } else {
      deps.log.info(logMeta, '[AD 目錄寫入] 目錄快照套用完成');
    }
  }

  async function discardRun(run: StagedRun): Promise<void> {
    const missing = missingSegments(run);
    const missingPreview = missing.slice(0, 20).join(',') + (missing.length > 20 ? '…' : '');
    const msg = `逾時未收齊分段(已收 ${run.segments.size}/${run.sync.segmentCount} 段,缺少第 ${missingPreview} 段;可能因傳送中斷或接收端拒收)`;
    const finishedAt = new Date(now());
    const startedMs = Date.parse(run.sync.startedAt);
    const startedAt = Number.isFinite(startedMs) ? new Date(startedMs) : finishedAt;

    await deps.store.recordSyncRun({
      runId: run.runId,
      domain: run.domain,
      computer: run.computer,
      dcDnsHostName: run.sync.dcDnsHostName,
      invocationId: run.sync.invocationId,
      kind: run.sync.kind,
      snapshotId: run.sync.snapshotId ?? null,
      usnFrom: run.sync.usnFrom ?? null,
      highestCommittedUsn: run.sync.highestCommittedUsn,
      segmentCount: run.sync.segmentCount,
      totalObjects: run.sync.totalObjects,
      upsertedCount: 0,
      deletedCount: 0,
      changeCount: 0,
      startedAt,
      finishedAt,
      status: 'discarded',
      message: msg,
    });
    await deps.redis.ack(run.entryIds);
    staged.delete(run.runId);
    deps.log.warn(
      {
        runId: run.runId,
        domain: run.domain,
        computer: run.computer,
        kind: run.sync.kind,
        receivedSegments: run.segments.size,
        segmentCount: run.sync.segmentCount,
      },
      '[AD 目錄寫入] 分段逾時未收齊,整批丟棄並記錄 discarded',
    );
  }

  /** N6 / S3: 單筆 runId 連續套用失敗超過重試上限或超過逾時門檻時,寫 status='failed'(僅安全錯誤碼)並 XACK,避免永久卡在 pending */
  async function failRun(run: StagedRun, errInfo: SafeErrorInfo): Promise<void> {
    const finishedAt = new Date(now());
    const startedMs = Date.parse(run.sync.startedAt);
    const startedAt = Number.isFinite(startedMs) ? new Date(startedMs) : finishedAt;
    const reason =
      run.failCount >= maxApplyRetries
        ? `套用失敗超過重試上限(失敗 ${run.failCount} 次;${errInfo.summary})`
        : `套用失敗超過逾時門檻(失敗 ${run.failCount} 次;${errInfo.summary})`;
    const backfillNote = run.sync.kind === 'incremental' ? ';增量異動將由下次每日完整快照補齊' : '';
    const msg = `${reason}${backfillNote}`;

    await deps.store.recordSyncRun({
      runId: run.runId,
      domain: run.domain,
      computer: run.computer,
      dcDnsHostName: run.sync.dcDnsHostName,
      invocationId: run.sync.invocationId,
      kind: run.sync.kind,
      snapshotId: run.sync.snapshotId ?? null,
      usnFrom: run.sync.usnFrom ?? null,
      highestCommittedUsn: run.sync.highestCommittedUsn,
      segmentCount: run.sync.segmentCount,
      totalObjects: run.sync.totalObjects,
      upsertedCount: 0,
      deletedCount: 0,
      changeCount: 0,
      startedAt,
      finishedAt,
      status: 'failed',
      message: msg,
    });
    await deps.redis.ack(run.entryIds);
    staged.delete(run.runId);
    deps.log.error(
      {
        runId: run.runId,
        domain: run.domain,
        computer: run.computer,
        kind: run.sync.kind,
        failCount: run.failCount,
        errName: errInfo.errName,
        ...(errInfo.errCode !== undefined ? { errCode: errInfo.errCode } : {}),
        ...(errInfo.sqlNumber !== undefined ? { sqlNumber: errInfo.sqlNumber } : {}),
      },
      '[AD 目錄寫入] 套用持續失敗,已記錄 failed 並 XACK 放棄重試',
    );
  }

  async function flush(): Promise<void> {
    const t = now();
    for (const run of [...staged.values()]) {
      if (run.nextRetryAt > t) continue;
      if (isComplete(run)) {
        try {
          await applyRun(run);
        } catch (err) {
          run.failCount++;
          const errInfo = extractSafeErrorInfo(err);
          const nowMs = now();
          if (nowMs - run.firstSeenAt >= segmentTimeoutMs || run.failCount >= maxApplyRetries) {
            try {
              await failRun(run, errInfo);
            } catch (failErr) {
              run.nextRetryAt = now() + retryBackoffMs;
              const fe = extractSafeErrorInfo(failErr);
              deps.log.warn(
                {
                  runId: run.runId,
                  domain: run.domain,
                  failCount: run.failCount,
                  errName: fe.errName,
                  ...(fe.errCode !== undefined ? { errCode: fe.errCode } : {}),
                  ...(fe.sqlNumber !== undefined ? { sqlNumber: fe.sqlNumber } : {}),
                },
                '[AD 目錄寫入] 記錄套用失敗狀態時發生錯誤(保留 pending,稍後重試)',
              );
            }
          } else {
            run.nextRetryAt = nowMs + retryBackoffMs;
            deps.log.warn(
              {
                runId: run.runId,
                domain: run.domain,
                failCount: run.failCount,
                errName: errInfo.errName,
                ...(errInfo.errCode !== undefined ? { errCode: errInfo.errCode } : {}),
                ...(errInfo.sqlNumber !== undefined ? { sqlNumber: errInfo.sqlNumber } : {}),
              },
              '[AD 目錄寫入] 套用失敗(保留 pending,稍後重試)',
            );
          }
        }
      } else if (t - run.firstSeenAt >= segmentTimeoutMs) {
        try {
          await discardRun(run);
        } catch (err) {
          run.nextRetryAt = now() + retryBackoffMs;
          const errInfo = extractSafeErrorInfo(err);
          deps.log.warn(
            {
              runId: run.runId,
              domain: run.domain,
              errName: errInfo.errName,
              ...(errInfo.errCode !== undefined ? { errCode: errInfo.errCode } : {}),
              ...(errInfo.sqlNumber !== undefined ? { sqlNumber: errInfo.sqlNumber } : {}),
            },
            '[AD 目錄寫入] 記錄逾時丟棄失敗(保留 pending,稍後重試)',
          );
        }
      }
    }
  }

  async function init(): Promise<void> {
    await deps.redis.ensureGroup();
    let after = '0-0';
    for (;;) {
      const pending = await deps.redis.readPending(after, READ_BATCH_SIZE);
      if (!pending.length) break;
      await ingestEntries(pending);
      after = pending[pending.length - 1]!.id;
      if (pending.length < READ_BATCH_SIZE) break;
    }
    initialized = true;
    await flush();
  }

  async function step(overrideBlockMs?: number): Promise<number> {
    if (!initialized) await init();
    const entries = await deps.redis.readNew(READ_BATCH_SIZE, overrideBlockMs ?? blockMs);
    if (entries.length) {
      await ingestEntries(entries);
    }
    await flush();
    return entries.length;
  }

  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      timer.unref();
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  return {
    init,
    step,
    flush,
    pendingRunCount: () => staged.size,

    start() {
      if (running) return;
      running = true;
      stopController = new AbortController();
      const { signal } = stopController;
      loopPromise = (async () => {
        while (!signal.aborted) {
          try {
            await step(blockMs);
          } catch (err) {
            if (signal.aborted) break;
            const errInfo = extractSafeErrorInfo(err);
            deps.log.warn(
              {
                errName: errInfo.errName,
                ...(errInfo.errCode !== undefined ? { errCode: errInfo.errCode } : {}),
                ...(errInfo.sqlNumber !== undefined ? { sqlNumber: errInfo.sqlNumber } : {}),
              },
              '[AD 目錄寫入] 讀取 Stream 失敗,稍後重試',
            );
            await sleep(5_000, signal);
          }
        }
      })().finally(() => {
        running = false;
      });
    },

    async stop() {
      if (!stopController) return;
      stopController.abort();
      stopController = null;
      await loopPromise?.catch(() => undefined);
      loopPromise = null;
    },
  };
}
