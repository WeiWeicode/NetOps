/**
 * AO-2c:AD 目錄差異計算純函式(N1、N4、20% 刪除防護、lockoutTime 三態)、背景寫入工作(分段收齊、逾時丟棄、重啟 pending 接續)、
 * GET /v1/ad/directory-status、POST /v1/ad/directory-resyncs(5 分鐘冷卻 429 帶 details.retryAfter)與設定測試。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { DirectoryStreamMessage, DirectoryStreamObject, DirectorySyncEnvelope } from '../../src/ad-receiver/directory-payload.js';
import { buildApp } from '../../src/app.js';
import { loadAd, loadConfig } from '../../src/config.js';
import {
  AD_FLAG_DISABLED,
  AD_FLAG_PWD_NEVER_EXPIRES,
  type AdDirectoryDomainSummary,
  type AdDirectoryStore,
  type AdGroupMemberRow,
  type AdObjectChangeRow,
  type AdObjectRow,
  type AdSyncRunInput,
  type AdSyncRunRow,
  type ApplyAdSyncBatchInput,
  type ApplyAdSyncBatchResult,
} from '../../src/infra/db/ad-directory.js';
import type { AdDirectoryRedis, AdDirRawEntry } from '../../src/infra/redis/ad-directory.js';
import type { AdStatusRedis } from '../../src/infra/redis/ad-status.js';
import { computeDirectoryDiff } from '../../src/modules/ad-directory/core/diff.js';
import { createAdDirectoryWriter } from '../../src/modules/ad-directory/writer.js';

const FIXTURE = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'test/fixtures/directory-payload.json'), 'utf8'),
) as {
  schemaVersion: 1;
  computer: string;
  domain: string;
  agentVersion: string;
  sync: DirectorySyncEnvelope;
  objects: DirectoryStreamObject[];
};

const USER_GUID = '13121110-1514-1716-1819-1a1b1c1d1e1f';
const GROUP_GUID = '23222120-2524-2726-2829-2a2b2c2d2e2f';
const COMP_GUID = '33323130-3534-3736-3839-3a3b3c3d3e3f';
const OU_GUID = '43424140-4544-4746-4849-4a4b4c4d4e4f';

/** 記憶體假 AdDirectoryStore(模擬單一交易與 N4 skippedMembers) */
class FakeAdDirectoryStore implements AdDirectoryStore {
  objects = new Map<string, AdObjectRow>();
  members = new Map<string, AdGroupMemberRow>();
  changes: AdObjectChangeRow[] = [];
  runs = new Map<string, AdSyncRunRow>();
  failNextApply = 0;
  listDomainStatusesCalls = 0;
  private changeSeq = 1;

  async getRunById(runId: string) {
    return this.runs.get(runId) ?? null;
  }
  async getLastOkFullRunTotal(domain: string) {
    const d = domain.toLowerCase();
    const match = [...this.runs.values()]
      .filter((r) => r.domain === d && r.kind === 'full' && r.status === 'ok')
      .sort(
        (a, b) =>
          Date.parse(b.startedAt) - Date.parse(a.startedAt) ||
          Date.parse(b.finishedAt) - Date.parse(a.finishedAt),
      )[0];
    return match ? match.totalObjects : null;
  }
  async listActiveObjectsByDomain(domain: string) {
    const d = domain.toLowerCase();
    return [...this.objects.values()].filter((o) => o.domain === d && o.deletedAt === null);
  }
  async listAllActiveObjects(domain?: string) {
    if (domain) return this.listActiveObjectsByDomain(domain);
    return [...this.objects.values()].filter((o) => o.deletedAt === null);
  }
  async getObjectByGuid(guid: string) {
    return this.objects.get(guid.toLowerCase()) ?? null;
  }
  async listObjectsByGuids(guids: readonly string[]) {
    return guids.map((g) => this.objects.get(g.toLowerCase())).filter((x): x is AdObjectRow => Boolean(x));
  }
  async listGroupMembersByGroups(groupGuids: readonly string[]) {
    const set = new Set(groupGuids.map((g) => g.toLowerCase()));
    return [...this.members.values()].filter((m) => set.has(m.groupGuid));
  }
  async listAllGroupMembersByDomain(domain: string) {
    const d = domain.toLowerCase();
    return [...this.members.values()].filter((m) => this.objects.get(m.groupGuid)?.domain === d);
  }
  async listAllGroupMembers(domain?: string) {
    if (domain) return this.listAllGroupMembersByDomain(domain);
    return [...this.members.values()];
  }
  async listMemberOfGroups() {
    return [];
  }
  async applySyncBatch(batch: ApplyAdSyncBatchInput): Promise<ApplyAdSyncBatchResult> {
    if (this.failNextApply > 0) {
      this.failNextApply--;
      throw new Error('DB temporarily unavailable');
    }
    if (this.runs.has(batch.run.runId)) {
      return { applied: false, duplicateRun: true, skippedMembers: 0 };
    }
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    for (const u of batch.upserts) {
      this.objects.set(u.objectGuid, {
        ...u,
        lockoutAt: iso(u.lockoutAt),
        accountExpiresAt: iso(u.accountExpiresAt),
        lastLogonAt: iso(u.lastLogonAt),
        pwdLastSetAt: iso(u.pwdLastSetAt),
        createdAt: iso(u.createdAt),
        changedAt: iso(u.changedAt),
        deletedAt: iso(u.deletedAt),
        syncedAt: u.syncedAt.toISOString(),
      });
    }
    for (const g of batch.deleteGuids) {
      const cur = this.objects.get(g);
      if (cur && cur.deletedAt === null) {
        this.objects.set(g, { ...cur, deletedAt: batch.syncedAt.toISOString(), syncedAt: batch.syncedAt.toISOString() });
      }
      for (const [k, m] of [...this.members.entries()]) {
        if (m.groupGuid === g || m.memberGuid === g) this.members.delete(k);
      }
    }
    for (const rm of batch.memberRemoves) {
      this.members.delete(`${rm.groupGuid}:${rm.memberGuid}`);
    }
    let skippedMembers = 0;
    for (const add of batch.memberAdds) {
      if (!this.objects.has(add.memberGuid) || !this.objects.has(add.groupGuid)) {
        skippedMembers++;
        continue;
      }
      this.members.set(`${add.groupGuid}:${add.memberGuid}`, {
        groupGuid: add.groupGuid,
        memberGuid: add.memberGuid,
        syncedAt: batch.syncedAt.toISOString(),
      });
    }
    for (const ch of batch.changes) {
      this.changes.push({
        id: this.changeSeq++,
        occurredAt: ch.occurredAt.toISOString(),
        domain: ch.domain,
        objectGuid: ch.objectGuid,
        objectClass: ch.objectClass,
        changeType: ch.changeType,
        relatedGuid: ch.relatedGuid ?? null,
        changes: ch.changes ?? null,
        source: ch.source,
        runId: ch.runId ?? batch.run.runId,
      });
    }
    const skipNote = skippedMembers > 0 ? `略過 ${skippedMembers} 筆不存在物件的群組成員` : null;
    const message = skipNote ? (batch.run.message ? `${batch.run.message}；${skipNote}` : skipNote) : batch.run.message;
    this.runs.set(batch.run.runId, {
      ...batch.run,
      message,
      startedAt: batch.run.startedAt.toISOString(),
      finishedAt: batch.run.finishedAt.toISOString(),
    });
    return { applied: true, duplicateRun: false, skippedMembers };
  }
  async recordSyncRun(run: AdSyncRunInput) {
    if (this.runs.has(run.runId)) return false;
    this.runs.set(run.runId, {
      ...run,
      startedAt: run.startedAt.toISOString(),
      finishedAt: run.finishedAt.toISOString(),
    });
    return true;
  }
  async confirmDeletionWarning() {
    return { ok: false as const, reason: 'not-found' as const };
  }
  async listDomainStatuses(): Promise<AdDirectoryDomainSummary[]> {
    this.listDomainStatusesCalls++;
    const byDomain = new Map<string, AdDirectoryDomainSummary>();
    const ensure = (domain: string) => {
      let s = byDomain.get(domain);
      if (!s) {
        s = {
          domain,
          counts: { total: 0, users: 0, enabledUsers: 0, disabledUsers: 0, groups: 0, computers: 0, ous: 0 },
          lastRun: null,
          lastFullRun: null,
        };
        byDomain.set(domain, s);
      }
      return s;
    };
    for (const o of this.objects.values()) {
      if (o.deletedAt !== null) continue;
      const s = ensure(o.domain);
      s.counts.total++;
      if (o.objectClass === 'user') {
        s.counts.users++;
        if ((o.flags & AD_FLAG_DISABLED) !== 0) s.counts.disabledUsers++;
        s.counts.enabledUsers = s.counts.users - s.counts.disabledUsers;
      } else if (o.objectClass === 'group') s.counts.groups++;
      else if (o.objectClass === 'computer') s.counts.computers++;
      else if (o.objectClass === 'organizationalUnit') s.counts.ous++;
    }
    const sortedRuns = [...this.runs.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    for (const r of sortedRuns) {
      const s = ensure(r.domain);
      if (!s.lastRun) s.lastRun = r;
      if (!s.lastFullRun && r.kind === 'full' && (r.status === 'ok' || r.status === 'warning')) s.lastFullRun = r;
    }
    return [...byDomain.values()].sort((a, b) => a.domain.localeCompare(b.domain));
  }
  async listRecentSyncRuns(domain?: string, limit = 20) {
    return [...this.runs.values()]
      .filter((r) => !domain || r.domain === domain.toLowerCase())
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, limit);
  }
  async listEffectiveGroupMembers() {
    return [];
  }
  async listObjectChanges(guid: string) {
    return this.changes.filter((c) => c.objectGuid === guid || c.relatedGuid === guid);
  }
  async listRecentGroupChanges() {
    return this.changes.filter((c) => c.changeType === 'member_add' || c.changeType === 'member_remove');
  }
  async upsertVpnGroup(): Promise<never> {
    throw new Error('not implemented');
  }
  async getVpnGroup() {
    return null;
  }
  async listVpnGroups() {
    return [];
  }
}

/** 記憶體假 AdDirectoryRedis(支援 pending 重啟接續、ack 與 5 分鐘冷卻) */
class FakeAdDirectoryRedis implements AdDirectoryRedis {
  entries: AdDirRawEntry[] = [];
  delivered = new Set<string>();
  acked = new Set<string>();
  resyncFlags = new Map<string, number>();
  cooldowns = new Map<string, number>();
  private seq = 1;
  constructor(private readonly now: () => number = Date.now) {}

  pushMessage(msg: DirectoryStreamMessage, tsMs = this.now()): string {
    const id = `${tsMs}-${this.seq++}`;
    this.entries.push({ id, data: JSON.stringify(msg) });
    return id;
  }

  async ensureGroup() {
    return true;
  }
  async readPending(after: string, count: number) {
    const out: AdDirRawEntry[] = [];
    for (const e of this.entries) {
      if (this.delivered.has(e.id) && !this.acked.has(e.id) && (after === '0-0' || e.id > after)) {
        out.push(e);
        if (out.length >= count) break;
      }
    }
    return out;
  }
  async readNew(count: number) {
    const out: AdDirRawEntry[] = [];
    for (const e of this.entries) {
      if (!this.delivered.has(e.id)) {
        this.delivered.add(e.id);
        out.push(e);
        if (out.length >= count) break;
      }
    }
    return out;
  }
  async ack(ids: readonly string[]) {
    for (const id of ids) this.acked.add(id);
  }
  async requestResync(domain: string, cooldownSec = 300, flagTtlSec = 600) {
    const d = domain.toLowerCase();
    const exp = this.cooldowns.get(d) ?? 0;
    const t = this.now();
    if (exp > t) {
      return { accepted: false, retryAfterSec: Math.max(1, Math.ceil((exp - t) / 1000)) };
    }
    this.cooldowns.set(d, t + cooldownSec * 1000);
    this.resyncFlags.set(d, t + flagTtlSec * 1000);
    return { accepted: true, retryAfterSec: 0 };
  }
  async getResyncState(domain: string) {
    const d = domain.toLowerCase();
    const t = this.now();
    const pending = (this.resyncFlags.get(d) ?? 0) > t;
    const exp = this.cooldowns.get(d) ?? 0;
    return { pending, cooldownRemainingSec: exp > t ? Math.ceil((exp - t) / 1000) : 0 };
  }
  async close() {}
}

describe('AO-2c 純函式 computeDirectoryDiff(N1、N4、20% 刪除防護、lockoutTime 三態)', () => {
  it('初次完整快照:建立 4 筆物件、解析已納管成員並略過跨網域 / 不存在成員(N4 不寫 member_add 異動並寫進 message)', () => {
    const t0 = new Date('2026-12-10T03:00:05.000Z');
    const { batch, unresolvedMembers, deleteSafeguardTriggered } = computeDirectoryDiff({
      computer: FIXTURE.computer,
      domain: FIXTURE.domain,
      sync: FIXTURE.sync,
      incomingObjects: FIXTURE.objects,
      existingObjects: [],
      existingMembers: [],
      lastFullObjectCount: null,
      finishedAt: t0,
    });

    assert.equal(deleteSafeguardTriggered, false);
    assert.equal(batch.upserts.length, 4);
    assert.equal(batch.deleteGuids.length, 0);
    // fixture 群組有 3 個 member DN:S112009 對應到 USER_GUID,Ameri1 / C113005 未在快照中 → 略過 2 筆
    assert.equal(unresolvedMembers, 2);
    assert.deepEqual(batch.memberAdds, [{ groupGuid: GROUP_GUID, memberGuid: USER_GUID }]);
    const memberAddChanges = batch.changes.filter((c) => c.changeType === 'member_add');
    assert.equal(memberAddChanges.length, 1, 'N4:被略過的成員不寫 member_add 異動');
    assert.match(batch.run.message ?? '', /略過 2 筆/);

    const user = batch.upserts.find((u) => u.objectGuid === USER_GUID)!;
    assert.equal(user.sam, 'S112009');
    assert.equal(user.ouPath, 'IT');
    assert.equal(user.flags, AD_FLAG_PWD_NEVER_EXPIRES);
    assert.equal(user.lockoutKnown, true);
    assert.equal(user.lockoutAt?.toISOString(), '2025-12-10T18:00:00.000Z');
  });

  it('增量異動:屬性差異只記白名單舊值→新值、時間格式正規化不誤報、lockoutTime 三態切換', () => {
    const t0 = new Date('2026-12-10T03:00:05.000Z');
    const first = computeDirectoryDiff({
      computer: FIXTURE.computer,
      domain: FIXTURE.domain,
      sync: FIXTURE.sync,
      incomingObjects: FIXTURE.objects,
      existingObjects: [],
      existingMembers: [],
      lastFullObjectCount: null,
      finishedAt: t0,
    });

    const existing: AdObjectRow[] = first.batch.upserts.map((u) => ({
      ...u,
      lockoutAt: u.lockoutAt?.toISOString() ?? null,
      accountExpiresAt: u.accountExpiresAt?.toISOString() ?? null,
      lastLogonAt: u.lastLogonAt?.toISOString() ?? null,
      pwdLastSetAt: u.pwdLastSetAt?.toISOString() ?? null,
      createdAt: u.createdAt?.toISOString() ?? null,
      changedAt: u.changedAt?.toISOString() ?? null,
      deletedAt: null,
      syncedAt: t0.toISOString(),
    }));

    // 增量:user 換部門且解除鎖定(lockoutTime: null);computer 不變但時間精度 Z vs .000Z
    const updatedUser: DirectoryStreamObject = {
      ...FIXTURE.objects[0]!,
      department: '網通部',
      lockoutTime: null,
      usnChanged: 120050,
    };
    const inc = computeDirectoryDiff({
      computer: FIXTURE.computer,
      domain: FIXTURE.domain,
      sync: { ...FIXTURE.sync, kind: 'incremental', runId: 'run-inc-1', snapshotId: undefined, usnFrom: 120011, totalObjects: 2 },
      incomingObjects: [updatedUser, FIXTURE.objects[2]!],
      existingObjects: existing,
      existingMembers: [],
      lastFullObjectCount: 4,
      finishedAt: new Date('2026-12-10T03:15:00.000Z'),
    });

    const updates = inc.batch.changes.filter((c) => c.changeType === 'update');
    assert.equal(updates.length, 1, '未變更的 computer 不應產生假 update');
    assert.deepEqual(updates[0]!.changes, {
      department: { old: '資訊部', new: '網通部' },
      lockoutAt: { old: '2025-12-10T18:00:00.000Z', new: null },
    });
  });

  it('完整快照刪除:少於等於 20% 正常標刪除並補 member_remove 異動(N1);少超過 20% 不標刪除並記 warning', () => {
    const t0 = new Date('2026-12-10T03:00:05.000Z');
    // 建 10 個物件(1 群組 + 9 使用者),群組含 user 1
    const baseObjs: DirectoryStreamObject[] = [
      {
        objectGuid: GROUP_GUID,
        objectClass: 'group',
        dn: 'CN=G1,OU=VPN Group,DC=gsmc,DC=com,DC=tw',
        samAccountName: 'G1',
        member: ['CN=U1,OU=IT,DC=gsmc,DC=com,DC=tw', 'CN=U2,OU=IT,DC=gsmc,DC=com,DC=tw'],
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        objectGuid: `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
        objectClass: 'user' as const,
        dn: `CN=U${i + 1},OU=IT,DC=gsmc,DC=com,DC=tw`,
        samAccountName: `U${i + 1}`,
        lockoutTime: null,
      })),
    ];
    const init = computeDirectoryDiff({
      computer: 'GSMC-DC1',
      domain: 'gsmc.com.tw',
      sync: { ...FIXTURE.sync, runId: 'full-1', snapshotId: 'full-1', totalObjects: 10 },
      incomingObjects: baseObjs,
      existingObjects: [],
      existingMembers: [],
      lastFullObjectCount: null,
      finishedAt: t0,
    });
    const existingRows: AdObjectRow[] = init.batch.upserts.map((u) => ({
      ...u,
      lockoutAt: null,
      accountExpiresAt: null,
      lastLogonAt: null,
      pwdLastSetAt: null,
      createdAt: null,
      changedAt: null,
      deletedAt: null,
      syncedAt: t0.toISOString(),
    }));
    const existingMembers: AdGroupMemberRow[] = init.batch.memberAdds.map((m) => ({ ...m, syncedAt: t0.toISOString() }));

    // 情境 A:少 1 個(10 → 9,減少 10% <= 20%)→ U1 標刪除且補 N1 member_remove(不重複)
    const afterDel = computeDirectoryDiff({
      computer: 'GSMC-DC1',
      domain: 'gsmc.com.tw',
      sync: { ...FIXTURE.sync, runId: 'full-2', snapshotId: 'full-2', totalObjects: 9 },
      incomingObjects: [
        { ...baseObjs[0]!, member: ['CN=U2,OU=IT,DC=gsmc,DC=com,DC=tw'] },
        ...baseObjs.slice(2),
      ],
      existingObjects: existingRows,
      existingMembers,
      lastFullObjectCount: 10,
      deleteDropThresholdPct: 20,
      finishedAt: new Date('2026-12-11T03:00:05.000Z'),
    });
    assert.equal(afterDel.deleteSafeguardTriggered, false);
    assert.equal(afterDel.batch.run.status, 'ok');
    assert.deepEqual(afterDel.batch.deleteGuids, ['00000000-0000-0000-0000-000000000001']);
    const rmChanges = afterDel.batch.changes.filter((c) => c.changeType === 'member_remove');
    assert.equal(rmChanges.length, 1, 'N1:刪除物件補 1 筆 member_remove 且不重複');
    assert.equal(rmChanges[0]!.objectGuid, GROUP_GUID);
    assert.equal(rmChanges[0]!.relatedGuid, '00000000-0000-0000-0000-000000000001');

    // 情境 B:少 3 個(10 → 7,減少 30% > 20%)→ 觸發保護,不標刪除,status = warning
    const safeguarded = computeDirectoryDiff({
      computer: 'GSMC-DC1',
      domain: 'gsmc.com.tw',
      sync: { ...FIXTURE.sync, runId: 'full-3', snapshotId: 'full-3', totalObjects: 7 },
      incomingObjects: baseObjs.slice(0, 7),
      existingObjects: existingRows,
      existingMembers,
      lastFullObjectCount: 10,
      deleteDropThresholdPct: 20,
      finishedAt: new Date('2026-12-11T03:00:05.000Z'),
    });
    assert.equal(safeguarded.deleteSafeguardTriggered, true);
    assert.equal(safeguarded.batch.run.status, 'warning');
    assert.deepEqual(safeguarded.batch.deleteGuids, []);
    assert.match(safeguarded.batch.run.message ?? '', /30\.0%.*超過門檻 20%/);
  });
});

describe('AO-2c 背景寫入工作 AdDirectoryWriter(收齊套用、逾時丟棄、重啟 pending 接續、日誌安全)', () => {
  const makeSeg = (runId: string, segment: number, segmentCount: number, objects: DirectoryStreamObject[], receivedAt: string): DirectoryStreamMessage => ({
    schemaVersion: 1,
    computer: 'GSMC-DC1',
    domain: 'gsmc.com.tw',
    agentVersion: '0.2.0',
    receivedAt,
    sync: {
      ...FIXTURE.sync,
      runId,
      snapshotId: runId,
      segment,
      segmentCount,
      totalObjects: 4,
    },
    objects,
  });

  it('分段未收齊不套用也不 XACK;收齊後單一交易寫入再 XACK;程序重啟從 pending 接續', async () => {
    let clock = Date.UTC(2026, 11, 10, 3, 0, 0);
    const logs: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
    const log = {
      info: (obj: Record<string, unknown>, msg: string) => void logs.push({ level: 'info', obj, msg }),
      warn: (obj: Record<string, unknown>, msg: string) => void logs.push({ level: 'warn', obj, msg }),
      error: (obj: Record<string, unknown>, msg: string) => void logs.push({ level: 'error', obj, msg }),
    };
    const redis = new FakeAdDirectoryRedis(() => clock);
    const store = new FakeAdDirectoryStore();

    // 寫入第 1/2 段
    const id1 = redis.pushMessage(makeSeg('run-multi', 1, 2, FIXTURE.objects.slice(0, 2), new Date(clock).toISOString()), clock);
    const w1 = createAdDirectoryWriter({ redis, store, log, now: () => clock });
    await w1.step(0);
    assert.equal(store.objects.size, 0, '未收齊前不可部分寫入');
    assert.equal(redis.acked.has(id1), false, '未收齊前不可 XACK');
    assert.equal(w1.pendingRunCount(), 1);

    // 模擬程序重啟:建立全新 writer(w2),應從 pending 讀回第 1 段
    clock += 10_000;
    const id2 = redis.pushMessage(makeSeg('run-multi', 2, 2, FIXTURE.objects.slice(2), new Date(clock).toISOString()), clock);
    const w2 = createAdDirectoryWriter({ redis, store, log, now: () => clock });
    await w2.step(0);

    assert.equal(store.objects.size, 4, '收齊 2 段後完整套用 4 筆物件');
    assert.equal(store.runs.get('run-multi')?.status, 'ok');
    assert.equal(redis.acked.has(id1), true);
    assert.equal(redis.acked.has(id2), true);
    assert.equal(w2.pendingRunCount(), 0);

    // 日誌不含個資與物件內容
    const blob = JSON.stringify(logs);
    assert.doesNotMatch(blob, /王小明|資訊部|VPN for GSMC/);
    assert.match(blob, /run-multi/);
  });

  it('逾時未收齊整批丟棄寫 discarded(含缺少段號,N5)並 XACK;重啟不重置逾時計時', async () => {
    let clock = Date.UTC(2026, 11, 10, 3, 0, 0);
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const redis = new FakeAdDirectoryRedis(() => clock);
    const store = new FakeAdDirectoryStore();

    const id1 = redis.pushMessage(makeSeg('run-timeout', 1, 3, FIXTURE.objects.slice(0, 1), new Date(clock).toISOString()), clock);
    const w1 = createAdDirectoryWriter({ redis, store, log, segmentTimeoutMs: 30 * 60_000, now: () => clock });
    await w1.step(0);
    assert.equal(store.runs.size, 0);

    // 25 分鐘後重啟,仍未逾時
    clock += 25 * 60_000;
    const w2 = createAdDirectoryWriter({ redis, store, log, segmentTimeoutMs: 30 * 60_000, now: () => clock });
    await w2.init();
    assert.equal(store.runs.size, 0);
    assert.equal(redis.acked.has(id1), false);

    // 再過 5 分鐘(合計 30 分鐘):整批丟棄寫 discarded
    clock += 5 * 60_000;
    await w2.flush();
    const run = store.runs.get('run-timeout');
    assert.ok(run);
    assert.equal(run.status, 'discarded');
    assert.match(run.message ?? '', /缺少第 2,3 段/);
    assert.equal(store.objects.size, 0, '丟棄時不部分套用');
    assert.equal(redis.acked.has(id1), true);
  });

  it('DB 暫時失敗時不 XACK,退避後重試成功', async () => {
    let clock = Date.UTC(2026, 11, 10, 3, 0, 0);
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const redis = new FakeAdDirectoryRedis(() => clock);
    const store = new FakeAdDirectoryStore();
    store.failNextApply = 1;

    const id1 = redis.pushMessage(makeSeg('run-retry', 1, 1, FIXTURE.objects, new Date(clock).toISOString()), clock);
    const w = createAdDirectoryWriter({ redis, store, log, retryBackoffMs: 10_000, now: () => clock });
    await w.step(0);
    assert.equal(store.objects.size, 0);
    assert.equal(redis.acked.has(id1), false, 'DB 失敗時不可 XACK');

    clock += 10_000;
    await w.flush();
    assert.equal(store.objects.size, 4);
    assert.equal(redis.acked.has(id1), true);
  });

  it('MR !296 M1:上次 ok 完整快照 1,600 筆,連續兩次完整快照皆只回 800 筆均不標刪除並記 warning,回到 1,600 筆恢復 ok', async () => {
    let clock = Date.UTC(2026, 11, 10, 3, 0, 0);
    const warns: Record<string, unknown>[] = [];
    const log = {
      info: () => undefined,
      warn: (obj: Record<string, unknown>) => void warns.push(obj),
      error: () => undefined,
    };
    const redis = new FakeAdDirectoryRedis(() => clock);
    const store = new FakeAdDirectoryStore();

    const allObjects: DirectoryStreamObject[] = Array.from({ length: 1600 }, (_, i) => ({
      objectGuid: `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      objectClass: 'user',
      dn: `CN=U${i + 1},OU=IT,DC=gsmc,DC=com,DC=tw`,
      samAccountName: `U${i + 1}`,
      lockoutTime: null,
    }));

    const pushFullRun = (runId: string, objects: DirectoryStreamObject[], tsMs: number) => {
      const iso = new Date(tsMs).toISOString();
      const segSize = 500;
      const segmentCount = Math.ceil(objects.length / segSize);
      for (let s = 1; s <= segmentCount; s++) {
        const slice = objects.slice((s - 1) * segSize, s * segSize);
        redis.pushMessage(
          {
            schemaVersion: 1,
            computer: 'GSMC-DC1',
            domain: 'gsmc.com.tw',
            agentVersion: '0.2.0',
            receivedAt: iso,
            sync: {
              ...FIXTURE.sync,
              kind: 'full',
              runId,
              snapshotId: runId,
              segment: s,
              segmentCount,
              totalObjects: objects.length,
              startedAt: iso,
            },
            objects: slice,
          },
          tsMs,
        );
      }
    };

    const w = createAdDirectoryWriter({ redis, store, log, deleteDropThresholdPct: 20, now: () => clock });

    // 1. 基準完整快照:1,600 筆 → ok
    pushFullRun('full-ok-1600', allObjects, clock);
    await w.step(0);
    assert.equal(store.runs.get('full-ok-1600')?.status, 'ok');
    assert.equal((await store.listActiveObjectsByDomain('gsmc.com.tw')).length, 1600);
    assert.equal(await store.getLastOkFullRunTotal('gsmc.com.tw'), 1600);

    // 2. 第 1 次異常完整快照:只回 800 筆(少 50% > 20%)→ 觸發刪除防護,不標刪除、status = warning
    clock += 6 * 3600_000;
    pushFullRun('full-warn-1', allObjects.slice(0, 800), clock);
    await w.step(0);
    const warn1 = store.runs.get('full-warn-1');
    assert.equal(warn1?.status, 'warning');
    assert.equal(warn1?.deletedCount, 0);
    assert.equal((await store.listActiveObjectsByDomain('gsmc.com.tw')).length, 1600, '第 1 次異常不可標記刪除');
    assert.equal(await store.getLastOkFullRunTotal('gsmc.com.tw'), 1600, 'warning 不可覆蓋 ok 防護基準');

    // 3. 第 2 次異常完整快照:仍只回 800 筆 → 基準仍為 1,600(少 50% > 20%),仍不標刪除、status = warning
    clock += 6 * 3600_000;
    pushFullRun('full-warn-2', allObjects.slice(0, 800), clock);
    await w.step(0);
    const warn2 = store.runs.get('full-warn-2');
    assert.equal(warn2?.status, 'warning');
    assert.equal(warn2?.deletedCount, 0);
    assert.equal((await store.listActiveObjectsByDomain('gsmc.com.tw')).length, 1600, '第 2 次異常仍不可標記刪除');
    assert.equal(warns.length, 2);

    // 4. 恢復正常完整快照:回到 1,600 筆 → status = ok
    clock += 6 * 3600_000;
    pushFullRun('full-recover-1600', allObjects, clock);
    await w.step(0);
    const recover = store.runs.get('full-recover-1600');
    assert.equal(recover?.status, 'ok');
    assert.equal(recover?.deletedCount, 0);
    assert.equal((await store.listActiveObjectsByDomain('gsmc.com.tw')).length, 1600);

    // 確認 applyRun 全程未呼叫 listDomainStatuses()(審查 N10)
    assert.equal(store.listDomainStatusesCalls, 0);
  });
});

describe('AO-2c API(GET /v1/ad/directory-status、POST /v1/ad/directory-resyncs)與設定', () => {
  let jwks: http.Server;
  let jwksUrl: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let dataDir: string;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ao2c-'));
  });

  after(() => {
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('尚無任何快照回 424 NETOPS_AD_DIRECTORY_NOT_SYNCED;同步後回 200 含物件計數與心跳狀態;POST 立即同步 5 分鐘冷卻回 429 帶 details.retryAfter', async () => {
    let clock = Date.UTC(2026, 11, 10, 3, 10, 0);
    const store = new FakeAdDirectoryStore();
    const dirRedis = new FakeAdDirectoryRedis(() => clock);
    const statusRedis: AdStatusRedis = {
      async heartbeats() {
        return [
          {
            computer: 'GSMC-DC1',
            fields: {
              domain: 'gsmc.com.tw',
              updatedAt: new Date(clock - 5_000).toISOString(),
              agentVersion: '0.2.0',
              data: JSON.stringify({
                directory: {
                  enabled: true,
                  lastSyncAt: '2026-12-10T03:00:05.000Z',
                  lastSyncKind: 'full',
                  lastFullSyncAt: '2026-12-10T03:00:05.000Z',
                  lastError: '',
                  objectCount: 4,
                  pendingSegments: 0,
                  skippedObjects: 0,
                },
              }),
            },
          },
        ];
      },
      async agentEvents() {
        return [];
      },
      async watermarks() {
        return {};
      },
      async close() {},
    };

    const app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        ad: { status: statusRedis, now: () => clock },
        adDirectory: { store, redis: dirRedis, worker: false, now: () => clock },
      },
    );
    const token = await sign({ sub: '1', emp: 'S112009', name: '佳緯', dept: 'S1800', roles: ['netops-admin'] });
    const headers = { 'x-internal-token': token };

    try {
      // OpenAPI 檢查:兩支 API 權限與稽核等級
      const doc = (await app.inject('/openapi.json')).json();
      assert.equal(doc.paths['/v1/ad/directory-status'].get['x-permission'], 'netops.ad-object.read');
      assert.equal(doc.paths['/v1/ad/directory-status'].get['x-audit-level'], 'meta');
      assert.equal(doc.paths['/v1/ad/directory-resyncs'].post['x-permission'], 'netops.ad-object.write');
      assert.equal(doc.paths['/v1/ad/directory-resyncs'].post['x-audit-level'], 'meta');

      // 1. 尚無快照 → 424 NETOPS_AD_DIRECTORY_NOT_SYNCED
      const rEmpty = await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers });
      assert.equal(rEmpty.statusCode, 424);
      assert.equal(rEmpty.json().code, 'NETOPS_AD_DIRECTORY_NOT_SYNCED');

      // 2. 套用一次完整快照後查詢 → 200
      const diff = computeDirectoryDiff({
        computer: FIXTURE.computer,
        domain: FIXTURE.domain,
        sync: FIXTURE.sync,
        incomingObjects: FIXTURE.objects,
        existingObjects: [],
        existingMembers: [],
        lastFullObjectCount: null,
        finishedAt: new Date(Date.UTC(2026, 11, 10, 3, 0, 5)),
      });
      await store.applySyncBatch(diff.batch);

      const rOk = await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers });
      assert.equal(rOk.statusCode, 200);
      const body = rOk.json();
      assert.equal(body.domains.length, 1);
      assert.equal(body.domains[0].domain, 'gsmc.com.tw');
      assert.equal(body.domains[0].stale, false);
      assert.equal(body.domains[0].counts.total, 4);
      assert.equal(body.domains[0].agents[0].computer, 'GSMC-DC1');
      assert.equal(body.domains[0].agents[0].directory.enabled, true);

      // 超過 1 小時沒同步 → stale = true
      clock += 61 * 60_000;
      const rStale = await app.inject({ method: 'GET', url: '/v1/ad/directory-status', headers });
      assert.equal(rStale.json().domains[0].stale, true);

      // 3. POST /v1/ad/directory-resyncs 第一次成功(202),省略 domain 自動推導唯一網域
      const rSync1 = await app.inject({ method: 'POST', url: '/v1/ad/directory-resyncs', headers, payload: {} });
      assert.equal(rSync1.statusCode, 202);
      assert.equal(rSync1.json().domain, 'gsmc.com.tw');
      assert.equal(rSync1.json().queued, true);
      assert.equal(rSync1.json().cooldownSec, 300);

      // 60 秒後再觸發 → 429 帶 details.retryAfter = 240
      clock += 60_000;
      const rSync2 = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-resyncs',
        headers,
        payload: { domain: 'GSMC.COM.TW' },
      });
      assert.equal(rSync2.statusCode, 429);
      assert.equal(rSync2.json().code, 'NETOPS_AD_RESYNC_COOLDOWN');
      assert.equal(rSync2.json().details.retryAfter, 240);

      // 滿 5 分鐘後再次觸發 → 202
      clock += 240_000;
      const rSync3 = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-resyncs',
        headers,
        payload: { domain: 'gsmc.com.tw' },
      });
      assert.equal(rSync3.statusCode, 202);

      // 無效 domain → 400
      const rBad = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-resyncs',
        headers,
        payload: { domain: 'bad..domain' },
      });
      assert.equal(rBad.statusCode, 400);

      // N9: 格式合法但未知/未納管的 domain → 400 VALIDATION_FAILED(不可灌 Redis key)
      const rUnknown = await app.inject({
        method: 'POST',
        url: '/v1/ad/directory-resyncs',
        headers,
        payload: { domain: 'unknown.corp.local' },
      });
      assert.equal(rUnknown.statusCode, 400);
      assert.equal(rUnknown.json().code, 'VALIDATION_FAILED');
      assert.equal(dirRedis.resyncFlags.has('unknown.corp.local'), false);
    } finally {
      await app.close();
    }
  });

  it('loadAd 正確載入與驗證 AO-2c 環境變數預設值與邊界', () => {
    const def = loadAd({}, 'dev', false);
    assert.deepEqual(
      [def.dirSegmentTimeoutMin, def.dirDeleteDropThresholdPct, def.dirResyncCooldownSec],
      [30, 20, 300],
    );
    const custom = loadAd(
      {
        NETOPS_AD_DIR_SEGMENT_TIMEOUT_MIN: '45',
        NETOPS_AD_DIR_DELETE_DROP_THRESHOLD_PCT: '15',
        NETOPS_AD_DIR_RESYNC_COOLDOWN_SEC: '600',
      },
      'test',
      false,
    );
    assert.deepEqual(
      [custom.dirSegmentTimeoutMin, custom.dirDeleteDropThresholdPct, custom.dirResyncCooldownSec],
      [45, 15, 600],
    );
    assert.throws(() => loadAd({ NETOPS_AD_DIR_DELETE_DROP_THRESHOLD_PCT: '0' }, 'dev', false));
    assert.throws(() => loadAd({ NETOPS_AD_DIR_SEGMENT_TIMEOUT_MIN: '0' }, 'dev', false));
  });

  it('N6 & N7: 連續套用失敗超過重試上限時寫 failed + XACK,且日誌與訊息只記 errCode/sqlNumber 不洩漏 err.message', async () => {
    let clock = Date.UTC(2026, 11, 11, 4, 0, 0);
    const logs: Record<string, unknown>[] = [];
    const log = {
      info: (o: Record<string, unknown>) => logs.push({ level: 'info', ...o }),
      warn: (o: Record<string, unknown>) => logs.push({ level: 'warn', ...o }),
      error: (o: Record<string, unknown>) => logs.push({ level: 'error', ...o }),
    };
    const redis = new FakeAdDirectoryRedis();
    const store = new FakeAdDirectoryStore();
    const SENSITIVE_ROW_DATA = 'SENSITIVE_CN_PASSWORD_VALUE_XYZ987';
    // 覆寫 applySyncBatch 拋出含 SQL number 與敏感 message 的錯誤
    store.applySyncBatch = async () => {
      const err = Object.assign(new Error(`Violation of PRIMARY KEY; duplicate value (${SENSITIVE_ROW_DATA})`), {
        name: 'RequestError',
        code: 'EREQUEST',
        number: 2627,
      });
      throw err;
    };

    redis.pushMessage(
      {
        schemaVersion: 1,
        computer: 'GSMC-DC1',
        domain: 'gsmc.com.tw',
        agentVersion: '0.2.0',
        receivedAt: new Date(clock).toISOString(),
        sync: { ...FIXTURE.sync, runId: 'run-fail-n6', snapshotId: 'run-fail-n6', segment: 1, segmentCount: 1, totalObjects: 1 },
        objects: [FIXTURE.objects[0]!],
      },
      clock,
    );

    const w = createAdDirectoryWriter({
      redis,
      store,
      log,
      maxApplyRetries: 3,
      retryBackoffMs: 1_000,
      segmentTimeoutMs: 30 * 60_000,
      now: () => clock,
    });

    // 第 1、2 次失敗:保留 pending 等待重試
    await w.step(0);
    assert.equal(w.pendingRunCount(), 1);
    assert.equal(redis.acked.size, 0);
    clock += 1_500;
    await w.flush();
    assert.equal(w.pendingRunCount(), 1);
    assert.equal(redis.acked.size, 0);

    // 第 3 次失敗:達 maxApplyRetries=3 → 寫 ad_sync_run status='failed' 並 XACK 清空
    clock += 1_500;
    await w.flush();
    assert.equal(w.pendingRunCount(), 0);
    assert.equal(redis.acked.size, 1);
    const failedRun = store.runs.get('run-fail-n6');
    assert.ok(failedRun);
    assert.equal(failedRun.status, 'failed');
    assert.ok(failedRun.message?.includes('EREQUEST'));
    assert.ok(failedRun.message?.includes('2627'));
    assert.ok(!failedRun.message?.includes(SENSITIVE_ROW_DATA), 'N7: ad_sync_run.message 絕不可包含原始 err.message');

    // N7: 日誌物件包含 errName/errCode/sqlNumber 且絕不含敏感 err.message
    const errLogs = logs.filter((l) => l.level === 'warn' || l.level === 'error');
    assert.equal(errLogs.length, 3);
    assert.equal(errLogs[0]?.errName, 'RequestError');
    assert.equal(errLogs[0]?.errCode, 'EREQUEST');
    assert.equal(errLogs[0]?.sqlNumber, 2627);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(SENSITIVE_ROW_DATA));
  });

  it('S3: 未達 maxApplyRetries 但超過 segmentTimeoutMs 時亦寫 failed + XACK,且 incremental 註記將由下次完整快照補齊', async () => {
    let clock = Date.UTC(2026, 11, 11, 5, 0, 0);
    const logs: Record<string, unknown>[] = [];
    const log = {
      info: (o: Record<string, unknown>) => logs.push({ level: 'info', ...o }),
      warn: (o: Record<string, unknown>) => logs.push({ level: 'warn', ...o }),
      error: (o: Record<string, unknown>) => logs.push({ level: 'error', ...o }),
    };
    const redis = new FakeAdDirectoryRedis(() => clock);
    const store = new FakeAdDirectoryStore();
    const SENSITIVE_TEXT = 'SECRET_INCREMENTAL_DETAIL_444';
    store.applySyncBatch = async () => {
      throw Object.assign(new Error(`Timeout writing ${SENSITIVE_TEXT}`), {
        name: 'RequestError',
        code: 'ETIMEOUT',
      });
    };

    redis.pushMessage(
      {
        schemaVersion: 1,
        computer: 'GSMC-DC1',
        domain: 'gsmc.com.tw',
        agentVersion: '0.2.0',
        receivedAt: new Date(clock).toISOString(),
        sync: {
          ...FIXTURE.sync,
          kind: 'incremental',
          runId: 'run-inc-timeout-s3',
          snapshotId: undefined,
          usnFrom: 120000,
          segment: 1,
          segmentCount: 1,
          totalObjects: 1,
        },
        objects: [FIXTURE.objects[0]!],
      },
      clock,
    );

    const w = createAdDirectoryWriter({
      redis,
      store,
      log,
      maxApplyRetries: 10,
      retryBackoffMs: 1_000,
      segmentTimeoutMs: 60_000,
      now: () => clock,
    });

    // 第 1 次失敗(尚未逾時、未達 maxApplyRetries):保留 pending
    await w.step(0);
    assert.equal(w.pendingRunCount(), 1);
    assert.equal(redis.acked.size, 0);

    // 推進時間超過 segmentTimeoutMs(60 秒)後再失敗(failCount=2 < maxApplyRetries=10)→ 寫 failed 並 XACK
    clock += 65_000;
    await w.flush();
    assert.equal(w.pendingRunCount(), 0);
    assert.equal(redis.acked.size, 1);
    const failedRun = store.runs.get('run-inc-timeout-s3');
    assert.ok(failedRun);
    assert.equal(failedRun.status, 'failed');
    assert.match(failedRun.message ?? '', /逾時門檻/);
    assert.match(failedRun.message ?? '', /ETIMEOUT/);
    assert.match(failedRun.message ?? '', /將由下次每日完整快照補齊/);
    assert.ok(!failedRun.message?.includes(SENSITIVE_TEXT));
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(SENSITIVE_TEXT));
  });
});
