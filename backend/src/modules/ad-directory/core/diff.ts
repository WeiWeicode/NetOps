/**
 * AD 目錄快照差異計算純函式(AO-2c;docs/AD-OBJECT-VPN-PLAN.md §5.1 規則 4–6、§5.2、§11 Q16)。
 * 不依賴 Fastify、SQL Server 或 Redis:
 *   - 將 AO-1 白名單物件轉成 ad_object 寫入格式(含 lockoutTime 三態、OU 路徑、大寫 sAMAccountName)
 *   - 計算屬性異動(只記白名單欄位舊值 → 新值,排除雜訊欄位)
 *   - 完整快照偵測刪除;物件數較上次完整快照減少超過門檻(預設 20%)時略過刪除並標 status = warning
 *   - N1:刪除物件時補齊相關群組的 member_remove 異動紀錄
 *   - N4:DN 對不到納管物件(跨網域 FSP、contact)的成員邊略過、不寫 member_add 異動,將略過筆數寫入 ad_sync_run.message
 */
import type { DirectoryStreamObject, DirectorySyncEnvelope } from '../../../ad-receiver/directory-payload.js';
import {
  encodeAdFlags,
  extractOuPath,
  type AdAttributeDiff,
  type AdGroupMemberRow,
  type AdObjectChangeInput,
  type AdObjectInput,
  type AdObjectRow,
  type AdSyncRunStatus,
  type ApplyAdSyncBatchInput,
} from '../../../infra/db/ad-directory.js';

export const DEFAULT_DELETE_DROP_THRESHOLD_PCT = 20;

export interface ComputeDirectoryDiffInput {
  computer: string;
  domain: string;
  sync: DirectorySyncEnvelope;
  incomingObjects: readonly DirectoryStreamObject[];
  /**
   * 既有物件:
   * - full 快照:該網域全部未刪除物件 + 本批重新出現的已軟刪除物件
   * - incremental:本批涵蓋的既有物件(含已軟刪除) + 同網域未刪除物件(供 DN → GUID 成員解析)
   */
  existingObjects: readonly AdObjectRow[];
  /** 目前資料庫中的群組成員邊(full:全網域;incremental:本批有異動的群組) */
  existingMembers: readonly AdGroupMemberRow[];
  /** 上一次成功完整快照的物件數(計算減少比例用;null 時退回目前有效物件數) */
  lastFullObjectCount: number | null;
  /** 物件數減少超過此百分比時不標記刪除(預設 20) */
  deleteDropThresholdPct?: number;
  finishedAt: Date;
}

export interface ComputeDirectoryDiffOutput {
  batch: ApplyAdSyncBatchInput;
  unresolvedMembers: number;
  deleteSafeguardTriggered: boolean;
}

function parseDateOpt(iso: string | undefined | null): Date | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function normIso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const ms = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** AO-1 Stream 物件 → ad_object 寫入格式(只讀白名單屬性) */
export function toAdObjectInput(
  obj: DirectoryStreamObject,
  domain: string,
  syncedAt: Date,
): AdObjectInput {
  const objectClass = obj.objectClass;
  let lockoutAt: Date | null = null;
  let lockoutKnown: boolean | null = null;
  if (objectClass === 'user') {
    if (Object.prototype.hasOwnProperty.call(obj, 'lockoutTime')) {
      if (obj.lockoutTime === null) {
        lockoutAt = null;
        lockoutKnown = true;
      } else {
        const parsed = parseDateOpt(obj.lockoutTime);
        lockoutAt = parsed;
        lockoutKnown = parsed !== null;
      }
    } else {
      // 欄位省略:不明,絕不當成未鎖定(§5.1 規則 6、Q16)
      lockoutAt = null;
      lockoutKnown = false;
    }
  }

  return {
    objectGuid: obj.objectGuid.toLowerCase(),
    domain: domain.toLowerCase(),
    objectClass,
    dn: obj.dn,
    ouPath: extractOuPath(obj.dn),
    name: obj.name ?? obj.ou ?? null,
    sam: obj.samAccountName ? obj.samAccountName.toUpperCase() : null,
    upn: obj.userPrincipalName ?? null,
    displayName: obj.displayName ?? null,
    department: obj.department ?? null,
    title: obj.title ?? null,
    mail: obj.mail ?? null,
    description: obj.description ?? null,
    flags: encodeAdFlags(obj.flags),
    lockoutAt,
    lockoutKnown,
    accountExpiresAt: parseDateOpt(obj.accountExpires),
    lastLogonAt: parseDateOpt(obj.lastLogonTimestamp),
    pwdLastSetAt: parseDateOpt(obj.pwdLastSet),
    groupScope: obj.groupScope ?? null,
    groupSecurity: obj.groupSecurity ?? null,
    managedBy: obj.managedBy ?? null,
    dnsHostName: obj.dnsHostName ?? null,
    os: obj.operatingSystem ?? null,
    osVersion: obj.operatingSystemVersion ?? null,
    hasGpLink: obj.hasGpLink ?? null,
    usnChanged: obj.usnChanged ?? null,
    createdAt: parseDateOpt(obj.whenCreated),
    changedAt: parseDateOpt(obj.whenChanged),
    deletedAt: null,
    syncedAt,
  };
}

/** 比對白名單欄位變化(不含 syncedAt / usnChanged / lastLogonAt 等高頻雜訊欄位) */
function diffWhitelistedAttributes(prev: AdObjectRow, next: AdObjectInput): AdAttributeDiff {
  const diff: AdAttributeDiff = {};
  const cmp = (field: string, oldVal: unknown, newVal: unknown) => {
    if (oldVal !== newVal) diff[field] = { old: oldVal, new: newVal };
  };

  cmp('dn', prev.dn, next.dn);
  cmp('ouPath', prev.ouPath, next.ouPath);
  cmp('name', prev.name, next.name);
  cmp('sam', prev.sam, next.sam);
  cmp('upn', prev.upn, next.upn);
  cmp('displayName', prev.displayName, next.displayName);
  cmp('department', prev.department, next.department);
  cmp('title', prev.title, next.title);
  cmp('mail', prev.mail, next.mail);
  cmp('description', prev.description, next.description);
  cmp('flags', prev.flags, next.flags);
  cmp('lockoutAt', normIso(prev.lockoutAt), normIso(next.lockoutAt));
  cmp('lockoutKnown', prev.lockoutKnown, next.lockoutKnown);
  cmp('accountExpiresAt', normIso(prev.accountExpiresAt), normIso(next.accountExpiresAt));
  cmp('pwdLastSetAt', normIso(prev.pwdLastSetAt), normIso(next.pwdLastSetAt));
  cmp('groupScope', prev.groupScope, next.groupScope);
  cmp('groupSecurity', prev.groupSecurity, next.groupSecurity);
  cmp('managedBy', prev.managedBy, next.managedBy);
  cmp('dnsHostName', prev.dnsHostName, next.dnsHostName);
  cmp('os', prev.os, next.os);
  cmp('osVersion', prev.osVersion, next.osVersion);
  cmp('hasGpLink', prev.hasGpLink, next.hasGpLink);
  if (prev.deletedAt !== null) {
    diff.deletedAt = { old: normIso(prev.deletedAt), new: null };
  }
  return diff;
}

/** 判斷資料庫列是否需要寫入(含 lastLogonAt / usnChanged / changedAt,完整快照跳過完全未變動的列) */
function needsRowUpdate(prev: AdObjectRow, next: AdObjectInput, attrDiff: AdAttributeDiff): boolean {
  if (Object.keys(attrDiff).length > 0) return true;
  if (normIso(prev.lastLogonAt) !== normIso(next.lastLogonAt)) return true;
  if (normIso(prev.createdAt) !== normIso(next.createdAt)) return true;
  if (normIso(prev.changedAt) !== normIso(next.changedAt)) return true;
  if (prev.usnChanged !== next.usnChanged) return true;
  return false;
}

export function computeDirectoryDiff(input: ComputeDirectoryDiffInput): ComputeDirectoryDiffOutput {
  const domain = input.domain.toLowerCase();
  const syncedAt = input.finishedAt;
  const thresholdPct = input.deleteDropThresholdPct ?? DEFAULT_DELETE_DROP_THRESHOLD_PCT;

  // 同一批次若有重複 objectGuid,以後段為準
  const incomingRawByGuid = new Map<string, DirectoryStreamObject>();
  for (const obj of input.incomingObjects) {
    incomingRawByGuid.set(obj.objectGuid.toLowerCase(), obj);
  }

  const existingByGuid = new Map<string, AdObjectRow>();
  const existingActive: AdObjectRow[] = [];
  for (const row of input.existingObjects) {
    const g = row.objectGuid.toLowerCase();
    existingByGuid.set(g, row);
    if (row.deletedAt === null) existingActive.push(row);
  }

  const upserts: AdObjectInput[] = [];
  const changes: AdObjectChangeInput[] = [];
  const incomingInputs = new Map<string, AdObjectInput>();

  // 1. 新增 / 更新物件
  for (const [guid, raw] of incomingRawByGuid) {
    const next = toAdObjectInput(raw, domain, syncedAt);
    incomingInputs.set(guid, next);
    const prev = existingByGuid.get(guid);
    if (!prev) {
      upserts.push(next);
      changes.push({
        occurredAt: syncedAt,
        domain,
        objectGuid: guid,
        objectClass: next.objectClass,
        changeType: 'create',
        source: 'snapshot',
        runId: input.sync.runId,
      });
    } else {
      const attrDiff = diffWhitelistedAttributes(prev, next);
      if (Object.keys(attrDiff).length > 0) {
        changes.push({
          occurredAt: syncedAt,
          domain,
          objectGuid: guid,
          objectClass: next.objectClass,
          changeType: 'update',
          changes: attrDiff,
          source: 'snapshot',
          runId: input.sync.runId,
        });
      }
      if (input.sync.kind === 'incremental' || needsRowUpdate(prev, next, attrDiff)) {
        upserts.push(next);
      }
    }
  }

  // 2. 完整快照刪除比對 + 減少門檻防護(§5.1 規則 5)
  const warnings: string[] = [];
  let status: AdSyncRunStatus = 'ok';
  let deleteSafeguardTriggered = false;
  const deleteGuids: string[] = [];
  const deletedGuidSet = new Set<string>();
  const emittedMemberRemoves = new Set<string>();

  if (input.sync.kind === 'full') {
    const missing = existingActive.filter((o) => !incomingInputs.has(o.objectGuid.toLowerCase()));
    const baseline =
      input.lastFullObjectCount !== null && input.lastFullObjectCount > 0
        ? input.lastFullObjectCount
        : existingActive.length;
    const dropPct = baseline > 0 ? ((baseline - incomingInputs.size) / baseline) * 100 : 0;

    if (missing.length > 0 && baseline > 0 && dropPct > thresholdPct) {
      deleteSafeguardTriggered = true;
      status = 'warning';
      warnings.push(
        `完整快照物件數由 ${baseline} 筆降至 ${incomingInputs.size} 筆(減少 ${dropPct.toFixed(1)}%,超過門檻 ${thresholdPct}%),略過 ${missing.length} 筆刪除標記,請人工確認`,
      );
    } else if (missing.length > 0) {
      for (const obj of missing) {
        const g = obj.objectGuid.toLowerCase();
        deleteGuids.push(g);
        deletedGuidSet.add(g);
        changes.push({
          occurredAt: syncedAt,
          domain,
          objectGuid: g,
          objectClass: obj.objectClass,
          changeType: 'delete',
          source: 'snapshot',
          runId: input.sync.runId,
        });
      }

      // 審查 N1:刪除物件時補齊該物件作為群組或成員的 member_remove 異動
      for (const edge of input.existingMembers) {
        const gg = edge.groupGuid.toLowerCase();
        const mg = edge.memberGuid.toLowerCase();
        if (deletedGuidSet.has(gg) || deletedGuidSet.has(mg)) {
          const key = `${gg}:${mg}`;
          if (!emittedMemberRemoves.has(key)) {
            emittedMemberRemoves.add(key);
            changes.push({
              occurredAt: syncedAt,
              domain,
              objectGuid: gg,
              objectClass: 'group',
              changeType: 'member_remove',
              relatedGuid: mg,
              source: 'snapshot',
              runId: input.sync.runId,
            });
          }
        }
      }
    }
  }

  // 3. 建立本網域 DN → object_guid 對照表與有效 GUID 集合(更新已改名物件的新 DN,排除本次已刪除物件)
  const dnToGuid = new Map<string, string>();
  const validObjectGuids = new Set<string>();
  for (const row of existingActive) {
    const g = row.objectGuid.toLowerCase();
    if (deletedGuidSet.has(g)) continue;
    validObjectGuids.add(g);
    if (!incomingInputs.has(g)) {
      dnToGuid.set(row.dn.toLowerCase(), g);
    }
  }
  for (const [g, next] of incomingInputs) {
    validObjectGuids.add(g);
    dnToGuid.set(next.dn.toLowerCase(), g);
  }

  // 4. 群組成員差異計算(N4:DN 對不到納管物件或不在 validObjectGuids 時略過且不寫 member_add 異動)
  const existingByGroup = new Map<string, Set<string>>();
  for (const edge of input.existingMembers) {
    const gg = edge.groupGuid.toLowerCase();
    const mg = edge.memberGuid.toLowerCase();
    let set = existingByGroup.get(gg);
    if (!set) {
      set = new Set<string>();
      existingByGroup.set(gg, set);
    }
    set.add(mg);
  }

  const memberAdds: { groupGuid: string; memberGuid: string }[] = [];
  const memberRemoves: { groupGuid: string; memberGuid: string }[] = [];
  let unresolvedMembers = 0;

  for (const [groupGuid, raw] of incomingRawByGuid) {
    if (raw.objectClass !== 'group' || raw.member === undefined) continue;
    const desired = new Set<string>();
    for (const memberDn of raw.member) {
      const targetGuid = dnToGuid.get(memberDn.trim().toLowerCase());
      if (!targetGuid || !validObjectGuids.has(targetGuid)) {
        unresolvedMembers++;
        continue;
      }
      desired.add(targetGuid);
    }

    const current = existingByGroup.get(groupGuid) ?? new Set<string>();
    for (const memberGuid of desired) {
      if (!current.has(memberGuid)) {
        memberAdds.push({ groupGuid, memberGuid });
        changes.push({
          occurredAt: syncedAt,
          domain,
          objectGuid: groupGuid,
          objectClass: 'group',
          changeType: 'member_add',
          relatedGuid: memberGuid,
          source: 'snapshot',
          runId: input.sync.runId,
        });
      }
    }
    for (const memberGuid of current) {
      if (!desired.has(memberGuid)) {
        const edgeKey = `${groupGuid}:${memberGuid}`;
        // 若成員已被刪除,applySyncBatch 第 2 步會刪邊且上方 N1 已寫 member_remove,避免重複寫入
        if (!deletedGuidSet.has(memberGuid)) {
          memberRemoves.push({ groupGuid, memberGuid });
        }
        if (!emittedMemberRemoves.has(edgeKey)) {
          emittedMemberRemoves.add(edgeKey);
          changes.push({
            occurredAt: syncedAt,
            domain,
            objectGuid: groupGuid,
            objectClass: 'group',
            changeType: 'member_remove',
            relatedGuid: memberGuid,
            source: 'snapshot',
            runId: input.sync.runId,
          });
        }
      }
    }
  }

  // 審查 N4:略過的跨網域 / contact 成員邊計數記在 ad_sync_run.message
  if (unresolvedMembers > 0) {
    warnings.push(`略過 ${unresolvedMembers} 筆未對應納管物件的群組成員(跨網域 FSP 或 contact)`);
  }

  const startedAt = parseDateOpt(input.sync.startedAt) ?? syncedAt;
  const message = warnings.length > 0 ? warnings.join('；').slice(0, 500) : null;

  return {
    batch: {
      run: {
        runId: input.sync.runId,
        domain,
        computer: input.computer,
        dcDnsHostName: input.sync.dcDnsHostName,
        invocationId: input.sync.invocationId,
        kind: input.sync.kind,
        snapshotId: input.sync.snapshotId ?? null,
        usnFrom: input.sync.usnFrom ?? null,
        highestCommittedUsn: input.sync.highestCommittedUsn,
        segmentCount: input.sync.segmentCount,
        totalObjects: input.sync.totalObjects,
        upsertedCount: upserts.length,
        deletedCount: deleteGuids.length,
        changeCount: changes.length,
        startedAt,
        finishedAt: syncedAt,
        status,
        message,
      },
      upserts,
      deleteGuids,
      syncedAt,
      memberAdds,
      memberRemoves,
      changes,
    },
    unresolvedMembers,
    deleteSafeguardTriggered,
  };
}
