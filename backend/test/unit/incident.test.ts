import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AppError } from '../../src/errors.js';
import type { IncidentDetail, IncidentStore } from '../../src/infra/db/incidents.js';
import { isValidTransition, validateEvidenceLink } from '../../src/modules/incident/service.js';
import { MAX_EVIDENCE_BYTES, MAX_LOG_SNAPSHOT_ROWS, prepareEvidencePayload } from '../../src/modules/incident/sources.js';

/** 記憶體假 IncidentStore,驗證路由、狀態機、樂觀鎖、證據清理與權限宣告 */
function createMemoryIncidentStore(): IncidentStore {
  let seq = 0;
  let evId = 0;
  let enId = 0;
  let ver = 1;
  const rows = new Map<string, IncidentDetail>();
  const nextVer = () => (ver++).toString(16).padStart(16, '0');
  const clone = <T>(v: T): T => structuredClone(v);

  return {
    async create(input) {
      seq++;
      const code = `INC-${input.year}-${String(seq).padStart(4, '0')}`;
      const detail: IncidentDetail = {
        id: code,
        dbId: seq,
        title: input.title,
        severity: input.severity,
        category: input.category,
        status: 'open',
        sources: [...input.sources],
        keys: [...input.keys],
        occurredFrom: input.occurredFrom ? input.occurredFrom.toISOString() : null,
        occurredTo: input.occurredTo ? input.occurredTo.toISOString() : null,
        assignee: input.assignee,
        openedAt: input.openedAt.toISOString(),
        openedBy: input.openedBy,
        resolvedAt: null,
        resolution: null,
        rootCause: null,
        updatedAt: input.openedAt.toISOString(),
        updatedByEmp: input.openedBy.emp,
        version: nextVer(),
        evidence: input.evidence.map((e) => ({
          id: ++evId,
          source: e.source,
          kind: e.kind,
          eventFrom: e.eventFrom,
          eventTo: e.eventTo,
          summary: e.summary,
          data: JSON.parse(e.serializedData),
          link: e.link,
          capturedAt: e.capturedAt.toISOString(),
          capturedBy: e.capturedBy,
        })),
        entries: input.entries.map((e) => ({
          id: ++enId,
          at: e.at.toISOString(),
          by: e.by,
          type: e.type,
          text: e.text,
          meta: e.meta,
        })),
      };
      rows.set(code, detail);
      return clone(detail);
    },
    async getByCode(code) {
      const r = rows.get(code);
      return r ? clone(r) : null;
    },
    async list(filter) {
      let list = [...rows.values()];
      if (filter.status) list = list.filter((r) => r.status === filter.status);
      if (filter.severity) list = list.filter((r) => r.severity === filter.severity);
      if (filter.category) list = list.filter((r) => r.category === filter.category);
      if (filter.source) list = list.filter((r) => r.sources.includes(filter.source!));
      if (filter.assignee) list = list.filter((r) => r.assignee?.emp === filter.assignee);
      if (filter.q) {
        const q = filter.q.toLowerCase();
        list = list.filter(
          (r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.keys.some((k) => k.value.toLowerCase().includes(q)),
        );
      }
      const total = list.length;
      const start = (filter.page - 1) * filter.pageSize;
      return { items: clone(list.slice(start, start + filter.pageSize)), total, page: filter.page, pageSize: filter.pageSize };
    },
    async findOpenByKey(keyType, keyValue) {
      return clone(
        [...rows.values()].filter(
          (r) =>
            (r.status === 'open' || r.status === 'investigating') &&
            r.keys.some((k) => k.type === keyType && k.value.toLowerCase() === keyValue.toLowerCase()),
        ),
      );
    },
    async update(code, expectedVersion, patch, entries) {
      const r = rows.get(code);
      if (!r) return null;
      if (r.version !== expectedVersion) throw new AppError(409, 'NETOPS_INCIDENT_VERSION_CONFLICT', '版本衝突');
      if (patch.title !== undefined) r.title = patch.title;
      if (patch.severity !== undefined) r.severity = patch.severity;
      if (patch.category !== undefined) r.category = patch.category;
      if (patch.status !== undefined) r.status = patch.status;
      if (patch.occurredFrom !== undefined) r.occurredFrom = patch.occurredFrom ? patch.occurredFrom.toISOString() : null;
      if (patch.occurredTo !== undefined) r.occurredTo = patch.occurredTo ? patch.occurredTo.toISOString() : null;
      if (patch.assignee !== undefined) r.assignee = patch.assignee;
      if (patch.resolvedAt !== undefined) r.resolvedAt = patch.resolvedAt ? patch.resolvedAt.toISOString() : null;
      if (patch.resolution !== undefined) r.resolution = patch.resolution;
      if (patch.rootCause !== undefined) r.rootCause = patch.rootCause;
      r.updatedAt = patch.updatedAt.toISOString();
      r.updatedByEmp = patch.updatedByEmp;
      r.version = nextVer();
      for (const e of entries) {
        r.entries.push({ id: ++enId, at: e.at.toISOString(), by: e.by, type: e.type, text: e.text, meta: e.meta });
      }
      return clone(r);
    },
    async addEntry(code, entry, autoInvestigate) {
      const r = rows.get(code);
      if (!r) return null;
      const created = { id: ++enId, at: entry.at.toISOString(), by: entry.by, type: entry.type, text: entry.text, meta: entry.meta };
      r.entries.push(created);
      if (autoInvestigate && r.status === 'open') {
        r.status = 'investigating';
        const ex = autoInvestigate.extraEntry;
        r.entries.push({ id: ++enId, at: ex.at.toISOString(), by: ex.by, type: ex.type, text: ex.text, meta: ex.meta });
      }
      r.updatedAt = entry.at.toISOString();
      r.updatedByEmp = entry.by.emp;
      r.version = nextVer();
      return { entry: clone(created), incident: clone(r) };
    },
    async addEvidence(code, evidence, keys, entry, auditMeta) {
      const r = rows.get(code);
      if (!r) return null;
      const created = {
        id: ++evId,
        source: evidence.source,
        kind: evidence.kind,
        eventFrom: evidence.eventFrom,
        eventTo: evidence.eventTo,
        summary: evidence.summary,
        data: JSON.parse(evidence.serializedData),
        link: evidence.link,
        capturedAt: evidence.capturedAt.toISOString(),
        capturedBy: evidence.capturedBy,
      };
      r.evidence.push(created);
      for (const k of keys) {
        if (!r.keys.some((x) => x.type === k.type && x.value.toLowerCase() === k.value.toLowerCase())) r.keys.push(k);
      }
      r.sources = [...new Set([...r.sources, evidence.source])].sort();
      if (evidence.eventFrom && (!r.occurredFrom || evidence.eventFrom < r.occurredFrom)) r.occurredFrom = evidence.eventFrom;
      if (evidence.eventTo && (!r.occurredTo || evidence.eventTo > r.occurredTo)) r.occurredTo = evidence.eventTo;
      r.updatedAt = auditMeta.updatedAt.toISOString();
      r.updatedByEmp = auditMeta.updatedByEmp;
      r.version = nextVer();
      r.entries.push({ id: ++enId, at: entry.at.toISOString(), by: entry.by, type: entry.type, text: entry.text, meta: entry.meta });
      return { evidence: clone(created), incident: clone(r) };
    },
    async timeline() {
      const items = [...rows.values()].map((r) => ({
        id: r.id,
        title: r.title,
        severity: r.severity,
        category: r.category,
        status: r.status,
        sources: r.sources,
        occurredFrom: r.occurredFrom,
        occurredTo: r.occurredTo,
        openedAt: r.openedAt,
        resolvedAt: r.resolvedAt,
        entries: r.entries.map((e) => ({ at: e.at, by: e.by, type: e.type, textPreview: (e.text ?? '').slice(0, 50) })),
      }));
      return { items, truncated: false };
    },
    async calendar(month) {
      return {
        month,
        days: [{ day: `${month}-01`, opened: rows.size, resolved: 0, active: rows.size, maxSeverity: 'high', threatCount: null }],
      };
    },
    async stats() {
      const all = [...rows.values()];
      return {
        opened: all.length,
        resolved: all.filter((r) => r.status === 'resolved').length,
        open: all.filter((r) => r.status === 'open').length,
        investigating: all.filter((r) => r.status === 'investigating').length,
        falsePositive: all.filter((r) => r.status === 'false-positive').length,
        avgResolveMinutes: null,
        byCategory: {},
        bySeverity: {},
        bySource: {},
      };
    },
  };
}

describe('證據來源白名單與大小上限(IR-1 §3.4)', () => {
  it('M2:AD 證據絕不存 message 全文(含 stats / query / 列欄位巢狀繞過),並抽出 account / ip / host keys', () => {
    const res = prepareEvidencePayload({
      source: 'ad',
      kind: 'log',
      data: {
        message: '機密全文不應留存',
        rawMessage: '也不應留存',
        stats: { total: 5, message: '藏在 stats 的全文', nested: { MESSAGE: '藏在深層的全文', ok: 1 } },
        query: { account: 'S112009', message: '藏在 query 的全文', raw_message: '也應刪除' },
        events: [
          {
            time: '2026-12-04T01:00:00Z',
            eventId: 4625,
            account: 'S112009',
            srcIp: '10.10.1.5',
            workstation: 'PC-01',
            dc: 'GSMC-DC1',
            reason: '密碼錯誤',
            message: 'An account failed to log on... FULL MESSAGE',
          },
          {
            time: '2026-12-04T01:05:00Z',
            eventId: 4625,
            account: { message: '藏在列物件裡的全文' },
          },
        ],
      },
    });
    const dumped = JSON.stringify(res.sanitizedData);
    assert.equal(dumped.includes('全文'), false, '任何巢狀層級都不應殘留 message 全文');
    assert.equal(dumped.includes('FULL MESSAGE'), false);
    const ev0 = (res.sanitizedData.events as Record<string, unknown>[])[0]!;
    const ev1 = (res.sanitizedData.events as Record<string, unknown>[])[1]!;
    assert.equal(ev0.account, 'S112009');
    assert.equal(ev0.dc, 'GSMC-DC1');
    assert.equal('account' in ev1, false, '列欄位值為物件時應被丟棄');
    assert.deepEqual(res.keys, [
      { type: 'account', value: 'S112009' },
      { type: 'ip', value: '10.10.1.5' },
      { type: 'host', value: 'PC-01' },
    ]);
    assert.equal(res.eventFrom, '2026-12-04T01:00:00.000Z');
  });

  it('M1:證據 link 只接受站內單一 / 路徑,拒絕 javascript:、//host、https://、反斜線與控制字元', () => {
    assert.equal(validateEvidenceLink('/firewall/search?ip=203.0.113.5'), '/firewall/search?ip=203.0.113.5');
    assert.equal(validateEvidenceLink(null), null);
    for (const bad of ['javascript:alert(1)', '//evil.example/x', 'https://evil.example', '/\\evil', '/path\nnewline']) {
      assert.throws(() => validateEvidenceLink(bad), (e: unknown) => e instanceof AppError && e.status === 400 && e.code === 'VALIDATION_FAILED', bad);
    }
  });

  it('建議 1:PA keysOf 排除內網 dstIp,只保留外部 dstIp 與 srcIp', () => {
    const res = prepareEvidencePayload({
      source: 'pa',
      kind: 'log',
      data: { srcIp: '203.0.113.5', dstIp: '10.10.130.3' },
    });
    assert.deepEqual(res.keys, [{ type: 'ip', value: '203.0.113.5' }]);
  });

  it('PA 證據超過 200 筆截斷並標記 truncated + totalCount;未知來源回 400;超過 256 KB 回 413', () => {
    const logs = Array.from({ length: 205 }, (_, i) => ({
      time: '2026-12-04T00:00:00Z',
      srcIp: '203.0.113.5',
      seqno: String(i + 1),
      extraRawDump: 'should-be-dropped',
    }));
    const res = prepareEvidencePayload({ source: 'pa', kind: 'log', data: { logs } });
    assert.equal((res.sanitizedData.logs as unknown[]).length, MAX_LOG_SNAPSHOT_ROWS);
    assert.equal(res.sanitizedData.totalCount, 205);
    assert.equal(res.sanitizedData.truncated, true);
    assert.equal('extraRawDump' in (res.sanitizedData.logs as Record<string, unknown>[])[0]!, false);

    assert.throws(
      () => prepareEvidencePayload({ source: 'unknown-src', kind: 'log', data: {} }),
      (e: unknown) => e instanceof AppError && e.status === 400 && e.code === 'NETOPS_INCIDENT_SOURCE_UNKNOWN',
    );

    assert.throws(
      () => prepareEvidencePayload({ source: 'pa', kind: 'stat', data: { stats: 'x'.repeat(MAX_EVIDENCE_BYTES + 100) } }),
      (e: unknown) => e instanceof AppError && e.status === 413 && e.code === 'NETOPS_INCIDENT_TOO_LARGE',
    );
  });

  it('狀態轉換規則(§3.5)', () => {
    assert.equal(isValidTransition('open', 'investigating'), true);
    assert.equal(isValidTransition('open', 'false-positive'), true);
    assert.equal(isValidTransition('open', 'resolved'), false);
    assert.equal(isValidTransition('investigating', 'resolved'), true);
    assert.equal(isValidTransition('investigating', 'false-positive'), true);
    assert.equal(isValidTransition('resolved', 'investigating'), true);
    assert.equal(isValidTransition('resolved', 'open'), false);
    assert.equal(isValidTransition('false-positive', 'investigating'), true);
  });

  it('IR-4 M1:各頁標記 draft 經 prepareEvidencePayload 清理後保留關鍵欄位與 stats / query', () => {
    const slice = prepareEvidencePayload({
      source: 'pa',
      kind: 'slice',
      data: { from: '2026-12-03T00:00:00Z', to: '2026-12-03T01:00:00Z', type: 'threat', ip: '203.0.113.5', bytes: 1024, stats: { sessions: 50, deny: 12 } },
    });
    assert.equal((slice.sanitizedData.stats as Record<string, unknown>).sessions, 50);
    assert.equal((slice.sanitizedData.stats as Record<string, unknown>).deny, 12);
    assert.equal(slice.sanitizedData.from, '2026-12-03T00:00:00Z');

    const events = prepareEvidencePayload({
      source: 'pa',
      kind: 'threat',
      data: { type: 'threat', from: '2026-12-01', to: '2026-12-03', threat: 'SQLi', count: 15, stats: { rows: 100, topCount: 15 } },
    });
    assert.equal(events.sanitizedData.threat, 'SQLi');
    assert.equal((events.sanitizedData.stats as Record<string, unknown>).rows, 100);

    const live = prepareEvidencePayload({
      source: 'pa',
      kind: 'ip',
      data: { ip: '203.0.113.5', stats: { focus: '203.0.113.5', bps: '10M', sessions: '120', cps: '5', denyPerMin: '3', threat5m: '1' } },
    });
    assert.equal(live.sanitizedData.ip, '203.0.113.5');
    assert.equal((live.sanitizedData.stats as Record<string, unknown>).denyPerMin, '3');

    const adSearch = prepareEvidencePayload({
      source: 'ad',
      kind: 'log',
      data: { eventId: 4728, account: 'admin', domain: 'GSMC', actor: 'ops', targetAccount: 'bob', group: 'Domain Admins', privileged: true },
    });
    assert.equal(adSearch.sanitizedData.domain, 'GSMC');
    assert.equal(adSearch.sanitizedData.targetAccount, 'bob');

    const adInsight = prepareEvidencePayload({
      source: 'ad',
      kind: 'stat',
      data: { from: '2026-12-01', to: '2026-12-03', query: { includeMachine: false } },
    });
    assert.equal((adInsight.sanitizedData.query as Record<string, unknown>).includeMachine, false);
  });
});

describe('事件處理紀錄 API(IR-1 §3.8)', () => {
  let app: FastifyInstance;
  let appNoDb: FastifyInstance;
  let jwks: http.Server;
  let dataDir: string;
  let sign: (claims: Record<string, unknown>) => Promise<string>;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    const jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    sign = (claims) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test' }).setIssuer('giganexus-bff').setAudience('netops-api').setExpirationTime('60s').sign(privateKey);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-ir1-'));
    const cfg = loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir });
    app = await buildApp(cfg, { incidentStore: createMemoryIncidentStore() });
    appNoDb = await buildApp(cfg, { incidentStore: null });
  });

  after(async () => {
    await app.close();
    await appNoDb.close();
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('建單 → open-by-key → 加處置自動轉 investigating → 結案 → 重開 → 版本衝突 409 → 不合法轉換 409', async () => {
    const token = await sign({ sub: '1', emp: 'S112009', name: '王網管' });
    const headers = { 'x-internal-token': token };

    // 1. 建單附 PA 證據
    const cRes = await app.inject({
      method: 'POST',
      url: '/v1/incidents',
      headers,
      payload: {
        title: '203.0.113.5 掃描內網',
        severity: 'high',
        category: 'scan',
        note: '從即時監控標記',
        evidence: [{ source: 'pa', kind: 'ip', summary: '高頻掃描', data: { ip: '203.0.113.5', count: 500 } }],
      },
    });
    assert.equal(cRes.statusCode, 201);
    const created = cRes.json();
    assert.match(created.id, /^INC-\d{4}-0001$/);
    assert.equal(created.status, 'open');
    assert.deepEqual(created.sources, ['pa']);
    assert.equal(created.openedBy.emp, 'S112009');
    assert.equal(typeof created.retentionDays?.paTraffic, 'number');
    assert.equal(typeof created.retentionDays?.paThreat, 'number');
    assert.equal(typeof created.retentionDays?.ad, 'number');

    // 2. open-by-key 查得到
    const obk = await app.inject({ method: 'GET', url: '/v1/incidents/open-by-key?type=ip&value=203.0.113.5', headers });
    assert.equal(obk.statusCode, 200);
    assert.equal(obk.json().items.length, 1);

    // 3. open 不能直接跳 resolved → 409 NETOPS_INCIDENT_INVALID_TRANSITION
    const badTrans = await app.inject({
      method: 'PATCH',
      url: `/v1/incidents/${created.id}`,
      headers,
      payload: { version: created.version, status: 'resolved', resolution: '直接結案', rootCause: 'external-attack' },
    });
    assert.equal(badTrans.statusCode, 409);
    assert.equal(badTrans.json().code, 'NETOPS_INCIDENT_INVALID_TRANSITION');

    // 4. 新增第一筆 action 紀錄自動轉 investigating
    const enRes = await app.inject({
      method: 'POST',
      url: `/v1/incidents/${created.id}/entries`,
      headers,
      payload: { type: 'action', text: '已於 PA 檢查規則' },
    });
    assert.equal(enRes.statusCode, 201);
    assert.equal(enRes.json().incident.status, 'investigating');
    const v2 = enRes.json().incident.version;

    // 5. 用舊 version 更新回 409 NETOPS_INCIDENT_VERSION_CONFLICT
    const conflict = await app.inject({
      method: 'PATCH',
      url: `/v1/incidents/${created.id}`,
      headers,
      payload: { version: created.version, title: '搶先改標題' },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().code, 'NETOPS_INCIDENT_VERSION_CONFLICT');

    // 6. 結案(帶正確 version)
    const resClose = await app.inject({
      method: 'PATCH',
      url: `/v1/incidents/${created.id}`,
      headers,
      payload: { version: v2, status: 'resolved', resolution: '已封鎖來源 IP', rootCause: 'external-attack' },
    });
    assert.equal(resClose.statusCode, 200);
    assert.equal(resClose.json().status, 'resolved');

    // 結案後 open-by-key 不再出現
    const obk2 = await app.inject({ method: 'GET', url: '/v1/incidents/open-by-key?type=ip&value=203.0.113.5', headers });
    assert.equal(obk2.json().items.length, 0);

    // 7. 重開
    const reopen = await app.inject({
      method: 'PATCH',
      url: `/v1/incidents/${created.id}`,
      headers,
      payload: { version: resClose.json().version, status: 'investigating', reopenReason: '同 IP 再次出現' },
    });
    assert.equal(reopen.statusCode, 200);
    assert.equal(reopen.json().status, 'investigating');

    // 8. 附加 AD 證據(含 message,應被移除)
    const addEv = await app.inject({
      method: 'POST',
      url: `/v1/incidents/${created.id}/evidence`,
      headers,
      payload: { source: 'ad', kind: 'account', summary: '密碼噴灑', data: { account: 'admin', message: 'SECRET FULLTEXT' } },
    });
    assert.equal(addEv.statusCode, 201);
    assert.deepEqual(addEv.json().incident.sources, ['ad', 'pa']);
    assert.equal('message' in addEv.json().evidence.data, false);

    // 9. 日曆、時間線、統計
    const cal = await app.inject({ method: 'GET', url: '/v1/incidents/calendar?month=2026-12', headers });
    assert.equal(cal.statusCode, 200);
    assert.equal(cal.json().days[0].threatCount, null);

    const tl = await app.inject({ method: 'GET', url: '/v1/incidents/timeline?from=2026-12-01T00:00:00Z&to=2026-12-31T23:59:59Z', headers });
    assert.equal(tl.statusCode, 200);
    assert.equal(tl.json().items.length, 1);

    const st = await app.inject({ method: 'GET', url: '/v1/incidents/stats?from=2026-12-01T00:00:00Z&to=2026-12-31T23:59:59Z', headers });
    assert.equal(st.statusCode, 200);
    assert.equal(st.json().opened, 1);
  });

  it('資料庫未設定 / 斷線回 424 NETOPS_DB_UNAVAILABLE;無 Token 回 401;無工號寫入回 403;不提供 DELETE API', async () => {
    const token = await sign({ sub: '1', emp: 'S112009', name: '王網管' });
    const res424 = await appNoDb.inject({ method: 'GET', url: '/v1/incidents', headers: { 'x-internal-token': token } });
    assert.equal(res424.statusCode, 424);
    assert.equal(res424.json().code, 'NETOPS_DB_UNAVAILABLE');

    const res401 = await app.inject({ method: 'GET', url: '/v1/incidents' });
    assert.equal(res401.statusCode, 401);

    const noEmpToken = await sign({ sub: '2' });
    const res403 = await app.inject({
      method: 'POST',
      url: '/v1/incidents',
      headers: { 'x-internal-token': noEmpToken },
      payload: { title: '無工號測試', severity: 'low', category: 'other' },
    });
    assert.equal(res403.statusCode, 403);
    assert.equal(res403.json().code, 'NETOPS_INCIDENT_AUTHOR_UNKNOWN');

    const del = await app.inject({ method: 'DELETE', url: '/v1/incidents/INC-2026-0001', headers: { 'x-internal-token': token } });
    assert.equal(del.statusCode, 404);

    // S2:不合法的 evidence.eventFrom、過長 assignee、未知 source 篩選皆回 400
    const badEvDate = await app.inject({
      method: 'POST',
      url: '/v1/incidents',
      headers: { 'x-internal-token': token },
      payload: {
        title: '日期格式錯誤測試',
        severity: 'low',
        category: 'other',
        evidence: [{ source: 'pa', kind: 'ip', summary: 'x', data: { ip: '1.2.3.4' }, eventFrom: 'not-a-date' }],
      },
    });
    assert.equal(badEvDate.statusCode, 400);

    const badSrcFilter = await app.inject({ method: 'GET', url: '/v1/incidents?source=bogus', headers: { 'x-internal-token': token } });
    assert.equal(badSrcFilter.statusCode, 400);
    assert.equal(badSrcFilter.json().code, 'NETOPS_INCIDENT_SOURCE_UNKNOWN');
  });

  it('SI-5 方案 B:endpoint 來源白名單清理、serial 鍵抽取與 open-by-key?type=serial 查詢', async () => {
    // 1. 白名單只保留電腦與更新合規資訊,移除敏感 / 非白名單欄位
    const prep = prepareEvidencePayload({
      source: 'endpoint',
      kind: 'winupdate',
      data: {
        serial: '00000000-0000-4000-8000-000000000001',
        computerName: 'IT-PC01',
        ip: '10.10.112.15',
        account: 'S112009',
        employeeId: 'S112009',
        userName: '王網管',
        department: '資訊部',
        osProduct: 'Windows 10 Pro',
        osVersion: '22H2',
        osBuild: '19045.6456',
        supportEnd: '2025-10-14',
        lastOsUpdate: '2025-11-11',
        status: 'eol',
        statusLabel: '停止支援',
        os_product_key: 'XXXXX-SECRET-KEY',
        password: 'secret',
        message: '不應存的原始訊息',
        logs: [{ raw: 'should-drop' }],
      },
    });
    assert.equal(prep.sanitizedData.computerName, 'IT-PC01');
    assert.equal(prep.sanitizedData.osProduct, 'Windows 10 Pro');
    assert.equal('os_product_key' in prep.sanitizedData, false);
    assert.equal('password' in prep.sanitizedData, false);
    assert.equal('message' in prep.sanitizedData, false);
    assert.equal('logs' in prep.sanitizedData, false);
    assert.deepEqual(prep.keys, [
      { type: 'serial', value: '00000000-0000-4000-8000-000000000001' },
      { type: 'host', value: 'IT-PC01' },
    ]);

    // 2. 透過 API 建單與 open-by-key?type=serial 查詢未結案事件單
    const token = await sign({ sub: '1', emp: 'S112009', name: '王網管' });
    const headers = { 'x-internal-token': token };
    const created = await app.inject({
      method: 'POST',
      url: '/v1/incidents',
      headers,
      payload: {
        title: 'IT-PC01 停止支援需汰換',
        severity: 'high',
        category: 'other',
        evidence: [
          {
            source: 'endpoint',
            kind: 'winupdate',
            summary: 'IT-PC01 · Windows 10 Pro 22H2 · 停止支援',
            link: '/smartit/winupdate?q=IT-PC01',
            data: {
              serial: '00000000-0000-4000-8000-000000000001',
              computerName: 'IT-PC01',
              ip: '10.10.112.15',
              userName: '王網管',
              department: '資訊部',
              osProduct: 'Windows 10 Pro',
              osVersion: '22H2',
              osBuild: '19045.6456',
              supportEnd: '2025-10-14',
              lastOsUpdate: '2025-11-11',
              status: 'eol',
              statusLabel: '停止支援',
            },
          },
        ],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const inc = created.json();
    assert.deepEqual(inc.sources, ['endpoint']);

    const openRes = await app.inject({
      method: 'GET',
      url: '/v1/incidents/open-by-key?type=serial&value=00000000-0000-4000-8000-000000000001',
      headers,
    });
    assert.equal(openRes.statusCode, 200, openRes.body);
    assert.equal(openRes.json().items.length, 1);
    assert.equal(openRes.json().items[0].id, inc.id);

    // 依 source=endpoint 篩選清單
    const listRes = await app.inject({ method: 'GET', url: '/v1/incidents?source=endpoint', headers });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().items.some((x: { id: string }) => x.id === inc.id), true);
  });
});
