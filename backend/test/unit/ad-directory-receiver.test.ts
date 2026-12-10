/**
 * AO-2b:netops-ad-receiver 的 POST /ad/v1/directory(gzip 解壓上限、白名單再過濾、網域核對、runId+segment 冪等、日誌不含個資)
 * 與 POST /ad/v1/heartbeat(directory 欄位驗證、directoryResync 一次性旗標消耗)。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { buildAdReceiverApp, type Log } from '../../src/ad-receiver/app.js';
import {
  DIRECTORY_MAX_DECOMPRESSED_BYTES,
  gunzipLimited,
  MAX_DIRECTORY_SEGMENT_OBJECTS,
  type DirectoryStreamMessage,
} from '../../src/ad-receiver/directory-payload.js';
import { parseTokenTable } from '../../src/ad-receiver/tokens.js';
import { AD_KEYS } from '../../src/infra/redis/ad-receiver.js';
import { DC1_TOKEN, DC2_TOKEN, FakeAdReceiverRedis, TOKEN_FILE } from '../fixtures/fake-ad-receiver.js';

const FIXTURE = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'test/fixtures/directory-payload.json'), 'utf8'),
) as Record<string, unknown>;

function cloneFixture(): Record<string, unknown> {
  return structuredClone(FIXTURE);
}

function setup() {
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  const log: Log = (level, msg, extra) => void logs.push({ level, msg, extra });
  const redis = new FakeAdReceiverRedis();
  const app = buildAdReceiverApp({
    tokens: parseTokenTable(TOKEN_FILE),
    redis,
    log,
    now: () => Date.UTC(2026, 11, 10, 3, 0, 5),
  });

  const postDir = (
    body: unknown,
    opts: { token?: string | null; gzip?: boolean; url?: string; headers?: Record<string, string> } = {},
  ) => {
    const token = opts.token === undefined ? DC1_TOKEN : opts.token;
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const payload = opts.gzip ? gzipSync(raw) : raw;
    return app.inject({
      method: 'POST',
      url: opts.url ?? '/ad/v1/directory',
      headers: {
        'content-type': 'application/json',
        ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}),
        ...(token ? { 'x-netops-ad-token': token } : {}),
        ...opts.headers,
      },
      payload,
    });
  };

  const postHb = (body: unknown, token: string | null = DC1_TOKEN) =>
    app.inject({
      method: 'POST',
      url: '/ad/v1/heartbeat',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-netops-ad-token': token } : {}) },
      payload: JSON.stringify(body),
    });

  return { app, redis, logs, postDir, postHb };
}

describe('AO-2b POST /ad/v1/directory:認證、網域核對、gzip 與防壓縮炸彈', () => {
  it('使用 AO-1 fixture(gzip 壓縮)成功寫入 netops:ad:dir Stream,日誌只記筆數與 runId 不含物件內容', async () => {
    const { postDir, redis, logs } = setup();
    assert.equal(AD_KEYS.directory, 'netops:ad:dir');

    const r = await postDir(cloneFixture(), { gzip: true });
    assert.equal(r.statusCode, 200);
    const body = r.json();
    assert.deepEqual(
      { ok: body.ok, accepted: body.accepted, duplicate: body.duplicate, runId: body.runId, segment: body.segment, segmentCount: body.segmentCount, objects: body.objects, strippedFields: body.strippedFields },
      { ok: true, accepted: true, duplicate: false, runId: 'GSMC-DC1-20261210T030000Z-F1', segment: 1, segmentCount: 1, objects: 4, strippedFields: 0 },
    );
    assert.equal(redis.dirStream.length, 1);
    const msg = JSON.parse(redis.dirStream[0]!) as DirectoryStreamMessage;
    assert.equal(msg.computer, 'GSMC-DC1');
    assert.equal(msg.domain, 'gsmc.com.tw');
    assert.equal(msg.receivedAt, '2026-12-10T03:00:05.000Z');
    assert.equal(msg.objects.length, 4);
    assert.equal(msg.objects[0]!.lockoutTime, '2025-12-10T18:00:00Z');

    // 日誌不含任何個資或物件內容(姓名、部門、說明、Token)
    const logBlob = JSON.stringify(logs);
    assert.doesNotMatch(logBlob, /王小明|資訊部|VPN for GSMC/);
    assert.doesNotMatch(logBlob, new RegExp(DC1_TOKEN));
    assert.match(logBlob, /GSMC-DC1-20261210T030000Z-F1/);
  });

  it('未壓縮(無 Content-Encoding 或 identity)也接受;不支援的 Content-Encoding 或 Content-Type 回 415', async () => {
    const { postDir } = setup();
    const r1 = await postDir(cloneFixture(), { gzip: false });
    assert.equal(r1.statusCode, 200);

    const rId = await postDir(cloneFixture(), { headers: { 'content-encoding': 'identity' } });
    assert.equal(rId.statusCode, 200);
    assert.equal(rId.json().duplicate, true);

    const rBr = await postDir(cloneFixture(), { headers: { 'content-encoding': 'br' } });
    assert.equal(rBr.statusCode, 415);
    assert.equal(rBr.json().code, 'NETOPS_AD_UNSUPPORTED_MEDIA_TYPE');

    const rXml = await postDir('<x/>', { headers: { 'content-type': 'application/xml' } });
    assert.equal(rXml.statusCode, 415);
  });

  it('防壓縮炸彈:解壓後超過 8 MB 回 413 NETOPS_AD_PAYLOAD_TOO_LARGE;壞 gzip 回 400', async () => {
    const { postDir, redis } = setup();
    // 9 MB 空白字元壓縮後只有約 9 KB,但解壓後超過 8 MB 上限
    const bomb = gzipSync(Buffer.alloc(DIRECTORY_MAX_DECOMPRESSED_BYTES + 1024 * 1024, 0x20));
    assert.ok(bomb.length < 100_000, '壓縮炸彈本身體積應遠小於 4 MB');
    assert.throws(() => gunzipLimited(bomb, DIRECTORY_MAX_DECOMPRESSED_BYTES), /超過大小上限/);

    const rBomb = await postDir(bomb, { headers: { 'content-encoding': 'gzip' } });
    assert.equal(rBomb.statusCode, 413);
    assert.equal(rBomb.json().code, 'NETOPS_AD_PAYLOAD_TOO_LARGE');

    const rBadGz = await postDir(Buffer.from('not-a-gzip-stream'), { headers: { 'content-encoding': 'gzip' } });
    assert.equal(rBadGz.statusCode, 400);
    assert.equal(rBadGz.json().code, 'NETOPS_AD_BAD_REQUEST');
    assert.equal(redis.dirStream.length, 0);
  });

  it('缺 Token / 壞 Token / 編碼路徑回 401 且不解壓;Token 網域或主機與 payload 不一致回 403(§5.1 規則 2)', async () => {
    const { postDir, redis } = setup();
    // 壓縮炸彈但沒有 Token → 401(先驗 Token 再解析)
    const bomb = gzipSync(Buffer.alloc(DIRECTORY_MAX_DECOMPRESSED_BYTES + 65536, 0x20));
    assert.equal((await postDir(bomb, { token: null, headers: { 'content-encoding': 'gzip' } })).statusCode, 401);
    assert.equal((await postDir(cloneFixture(), { token: null, url: '/%61d/v1/directory' })).statusCode, 401);

    // DC1 Token 冒充 gsc.com.tw 或 GSC-DC2 → 403
    const wrongDomain = cloneFixture();
    wrongDomain.domain = 'gsc.com.tw';
    const rDom = await postDir(wrongDomain, { gzip: true });
    assert.equal(rDom.statusCode, 403);
    assert.equal(rDom.json().code, 'NETOPS_AD_IDENTITY_MISMATCH');

    const wrongToken = await postDir(cloneFixture(), { token: DC2_TOKEN, gzip: true });
    assert.equal(wrongToken.statusCode, 403);

    // 大小寫不同仍放行,寫進 Stream 以 Token 對應表為準
    const mixedCase = cloneFixture();
    mixedCase.computer = 'gsmc-dc1';
    mixedCase.domain = 'GSMC.COM.TW';
    const rOk = await postDir(mixedCase, { gzip: true });
    assert.equal(rOk.statusCode, 200);
    const saved = JSON.parse(redis.dirStream[0]!) as DirectoryStreamMessage;
    assert.deepEqual([saved.computer, saved.domain], ['GSMC-DC1', 'gsmc.com.tw']);
  });
});

describe('AO-2b POST /ad/v1/directory:白名單再過濾、lockoutTime 三態與冪等去重', () => {
  it('丟棄所有白名單以外與跨類別欄位(含禁止屬性與 flags.lockedOut),保留 lockoutTime 三態(Q16)', async () => {
    const { postDir, redis } = setup();
    const payload = cloneFixture();
    const objects = payload.objects as Record<string, unknown>[];
    // user 1:注入禁止屬性 + 跨類別屬性 + flags.lockedOut + 明確 lockoutTime: null
    objects[0] = {
      ...objects[0],
      unicodePwd: 'SECRET_HASH',
      'ms-Mcs-AdmPwd': 'LAPS_PW',
      userCertificate: 'CERT_BLOB',
      thumbnailPhoto: 'PHOTO',
      'msFVE-RecoveryPassword': 'BITLOCKER',
      member: ['CN=ShouldDrop,DC=gsmc,DC=com,DC=tw'],
      flags: { disabled: false, passwordNeverExpires: true, passwordNotRequired: false, lockedOut: true },
      lockoutTime: null,
    };
    // computer:注入 lockoutTime 與 passwordNeverExpires(computer 白名單不含)
    objects[2] = {
      ...objects[2],
      lockoutTime: '2025-12-10T18:00:00Z',
      flags: { disabled: true, passwordNeverExpires: true },
    };
    // 再加兩個 user 測 lockoutTime 省略(不明)與壞值(應省略而非轉 null)
    objects.push(
      {
        objectGuid: '53525150-5554-5756-5859-5a5b5c5d5e5f',
        objectClass: 'user',
        dn: 'CN=U2,OU=IT,DC=gsmc,DC=com,DC=tw',
        samAccountName: 'U2',
      },
      {
        objectGuid: '63626160-6564-6766-6869-6a6b6c6d6e6f',
        objectClass: 'user',
        dn: 'CN=U3,OU=IT,DC=gsmc,DC=com,DC=tw',
        samAccountName: 'U3',
        lockoutTime: 'not-a-timestamp',
      },
    );

    const r = await postDir(payload, { gzip: true });
    assert.equal(r.statusCode, 200);
    // 6 個 user 多餘欄位 + flags.lockedOut + computer lockoutTime + computer flags.passwordNeverExpires = 9
    assert.equal(r.json().strippedFields, 9);

    const savedJson = redis.dirStream[0]!;
    assert.doesNotMatch(savedJson, /SECRET_HASH|LAPS_PW|CERT_BLOB|PHOTO|BITLOCKER|ShouldDrop|lockedOut/);

    const saved = JSON.parse(savedJson) as DirectoryStreamMessage;
    // user 1:lockoutTime 明確保留 null
    assert.equal(Object.prototype.hasOwnProperty.call(saved.objects[0]!, 'lockoutTime'), true);
    assert.equal(saved.objects[0]!.lockoutTime, null);
    // computer:沒有 lockoutTime、flags 只有 disabled
    assert.equal('lockoutTime' in saved.objects[2]!, false);
    assert.deepEqual(saved.objects[2]!.flags, { disabled: true });
    // user 2(省略)與 user 3(壞值):皆省略 lockoutTime,不當成 null 未鎖定
    assert.equal('lockoutTime' in saved.objects[4]!, false);
    assert.equal('lockoutTime' in saved.objects[5]!, false);
  });

  it('同一 runId + segment 重送冪等忽略(§5.1 規則 3);不同 segment 或不同 runId 照收;Redis 斷線回 503', async () => {
    const { postDir, redis } = setup();
    const seg1 = cloneFixture();
    (seg1.sync as Record<string, unknown>).segmentCount = 2;
    const seg2 = cloneFixture();
    (seg2.sync as Record<string, unknown>).segment = 2;
    (seg2.sync as Record<string, unknown>).segmentCount = 2;

    const r1 = await postDir(seg1, { gzip: true });
    assert.equal(r1.statusCode, 200);
    assert.deepEqual([r1.json().accepted, r1.json().duplicate], [true, false]);

    // 重送 seg1:回 200 但不重複寫 Stream
    const r1Dup = await postDir(seg1, { gzip: true });
    assert.equal(r1Dup.statusCode, 200);
    assert.deepEqual([r1Dup.json().accepted, r1Dup.json().duplicate], [false, true]);
    assert.equal(redis.dirStream.length, 1);

    // Redis 斷線時 seg2 回 503,Agent 之後重送可成功
    redis.fail = 1;
    const r503 = await postDir(seg2, { gzip: true });
    assert.equal(r503.statusCode, 503);
    assert.equal(r503.json().code, 'NETOPS_AD_UNAVAILABLE');
    assert.equal(redis.dirStream.length, 1);

    const r2 = await postDir(seg2, { gzip: true });
    assert.equal(r2.statusCode, 200);
    assert.deepEqual([r2.json().accepted, r2.json().duplicate], [true, false]);
    assert.equal(redis.dirStream.length, 2);
  });

  it('超過單段上限(500 筆)或格式錯誤回 400', async () => {
    const { postDir } = setup();
    const tooMany = cloneFixture();
    const sample = (tooMany.objects as unknown[])[0]!;
    tooMany.objects = Array.from({ length: MAX_DIRECTORY_SEGMENT_OBJECTS + 1 }, () => sample);
    const rMany = await postDir(tooMany);
    assert.equal(rMany.statusCode, 400);
    assert.equal(rMany.json().code, 'NETOPS_AD_TOO_MANY_OBJECTS');

    const badVer = cloneFixture();
    badVer.schemaVersion = 2;
    assert.equal((await postDir(badVer)).statusCode, 400);

    const noSnap = cloneFixture();
    delete (noSnap.sync as Record<string, unknown>).snapshotId;
    assert.equal((await postDir(noSnap)).statusCode, 400);

    const badSeg = cloneFixture();
    (badSeg.sync as Record<string, unknown>).segment = 2;
    (badSeg.sync as Record<string, unknown>).segmentCount = 1;
    assert.equal((await postDir(badSeg)).statusCode, 400);

    const badGuid = cloneFixture();
    ((badGuid.objects as Record<string, unknown>[])[0]!).objectGuid = 'not-a-uuid';
    assert.equal((await postDir(badGuid)).statusCode, 400);
  });
});

describe('AO-2b POST /ad/v1/heartbeat:directory 欄位與 directoryResync 旗標', () => {
  it('接受 AO-1 directory 狀態欄位並正規化儲存;欄位格式錯誤回 400', async () => {
    const { postHb, redis } = setup();
    const r = await postHb({
      computer: 'GSMC-DC1',
      domain: 'gsmc.com.tw',
      agentVersion: '0.2.0',
      directory: {
        enabled: true,
        lastSyncAt: '2026-12-10T03:00:05.000Z',
        lastSyncKind: 'full',
        lastFullSyncAt: '2026-12-10T03:00:05.000Z',
        lastError: '',
        objectCount: 1594,
        pendingSegments: 0,
        skippedObjects: 0,
        extraIgnored: 'drop-me',
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().directoryResync, undefined);

    const hb = redis.heartbeats.get('GSMC-DC1')!;
    assert.equal(hb.directoryEnabled, '1');
    const saved = JSON.parse(hb.data!);
    assert.equal(saved.directory.objectCount, 1594);
    assert.equal('extraIgnored' in saved.directory, false);

    // 壞格式回 400
    for (const badDir of [
      'not-obj',
      { enabled: 'yes' },
      { enabled: true, lastSyncAt: '2026-12-10 03:00:00' },
      { enabled: true, lastSyncKind: 'delta' },
      { enabled: true, objectCount: -1 },
    ]) {
      const bad = await postHb({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', directory: badDir });
      assert.equal(bad.statusCode, 400, JSON.stringify(badDir));
    }
  });

  it('有立即同步旗標時,只有啟用 directory.enabled=true 的 DC 心跳才消耗並帶回 directoryResync: true', async () => {
    const { postHb, redis } = setup();
    redis.dirResyncFlags.add('gsmc.com.tw');

    // 未帶 directory 或 directory.enabled=false:不可消耗旗標、不帶 directoryResync
    const rNoDir = await postHb({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw' });
    assert.equal(rNoDir.statusCode, 200);
    assert.equal(rNoDir.json().directoryResync, undefined);
    assert.equal(redis.dirResyncFlags.has('gsmc.com.tw'), true);

    const rDisabled = await postHb({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', directory: { enabled: false } });
    assert.equal(rDisabled.statusCode, 200);
    assert.equal(rDisabled.json().directoryResync, undefined);
    assert.equal(redis.dirResyncFlags.has('gsmc.com.tw'), true);

    // 啟用 directory.enabled=true:原子消耗旗標並回傳 directoryResync: true
    const rEnabled = await postHb({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', directory: { enabled: true } });
    assert.equal(rEnabled.statusCode, 200);
    assert.equal(rEnabled.json().directoryResync, true);
    assert.equal(redis.dirResyncFlags.has('gsmc.com.tw'), false);

    // 下一次心跳不再帶 directoryResync
    const rNext = await postHb({ computer: 'GSMC-DC1', domain: 'gsmc.com.tw', directory: { enabled: true } });
    assert.equal(rNext.statusCode, 200);
    assert.equal(rNext.json().directoryResync, undefined);
  });
});
