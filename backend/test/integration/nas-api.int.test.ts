/**
 * NS-8 整合測試:真 Redis 7.4 + 真 ClickHouse 26.3(CI check:ingest-int 一次性容器;netops_reader 唯讀帳號)。
 * 環境變數:INT_REDIS_URL、INT_CLICKHOUSE_URL(127.0.0.1)、INT_CLICKHOUSE_PASSWORD_FILE(netops_writer)、INT_CLICKHOUSE_READER_PASSWORD_FILE(netops_reader)。
 * 驗證:
 *   - netops_reader 可經 API 查詢 overview / heatmap / events / file-ops / file-activities / findings / status(含分頁)
 *   - 唯讀帳號 netops_reader 無法對 ClickHouse 寫入(INSERT 被拒絕)
 *   - ClickHouse 無法連線時 API 回 503 NETOPS_CLICKHOUSE_UNAVAILABLE
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { dayStartMs, taipeiDay } from '../../src/infra/clickhouse/archive.js';
import { createClickHouseWriter } from '../../src/infra/clickhouse/index.js';
import { createNasChReader } from '../../src/infra/clickhouse/nas-reader.js';
import { createNasReceiverRedis } from '../../src/infra/redis/nas-receiver.js';
import { connectNasStatusRedis } from '../../src/infra/redis/nas-status.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
const CH_URL = process.env.INT_CLICKHOUSE_URL ?? '';
const local = (u: string) => /^(redis|http):\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
if (!local(REDIS_URL) || !local(CH_URL)) {
  throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL 與 INT_CLICKHOUSE_URL(127.0.0.1)');
}

const secret = (k: string) => fs.readFileSync(process.env[k] ?? '', 'utf8').trim();
const writerCfg = { url: CH_URL, user: 'netops_writer', password: secret('INT_CLICKHOUSE_PASSWORD_FILE') };
const readerCfg = { url: CH_URL, user: 'netops_reader', password: secret('INT_CLICKHOUSE_READER_PASSWORD_FILE') };

const HOST = `API-NAS-${randomBytes(4).toString('hex').toUpperCase()}`;
const NOW_MS = Date.now();
const D = taipeiDay(NOW_MS);
// 對齊 5 分鐘桶開頭(+5s),確保 12 筆登入失敗全落在同一 5 分鐘窗內且不晚於 NOW_MS(避免跨桶造成 CI 偶發失敗)
const BASE_MS = Math.max(dayStartMs(D) + 5_000, Math.floor((NOW_MS - 30_000) / 300_000) * 300_000 + 5_000);
const taipeiStr = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

describe('NS-8 整合測試:NAS API(真 ClickHouse netops_reader + 真 Redis)', () => {
  let jwks: http.Server;
  let jwksUrl: string;
  let token: string;
  let dataDir: string;
  let app: FastifyInstance;
  let rClient: Redis;

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    jwks = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
    token = await new SignJWT({ sub: '1', emp: 'S90001', name: '整合測試網管', dept: 'IT', roles: ['netops-admin'] })
      .setProtectedHeader({ alg: 'ES256', kid: 'test' })
      .setIssuer('giganexus-bff')
      .setAudience('netops-api')
      .setExpirationTime('120s')
      .sign(privateKey);

    // 用 netops_writer 寫入 12 筆登入失敗(觸發 NA-1)與 3 筆檔案刪除
    const writer = createClickHouseWriter(writerCfg);
    const tokSuffix = randomBytes(4).toString('hex');
    await writer.insert(
      'nas_events',
      Array.from({ length: 12 }, (_, i) => ({
        event_time: taipeiStr(BASE_MS + i * 1000),
        received_at: new Date(NOW_MS).toISOString(),
        host: HOST,
        app: 'Connection',
        severity: 4,
        category: 'auth',
        action: 'login_fail',
        protocol: 'dsm',
        event_id: '0x0015',
        seq_id: 900 + i,
        account: 'int-user01',
        account_type: 'local',
        is_admin: 0,
        src_ip: '::ffff:192.0.2.88',
        target: 'DSM',
        result: 'failure',
        message: `User [int-user01] failed #${i}`,
        parse_ver: 1,
      })),
      `ns8-int-ev-${tokSuffix}`,
    );
    await writer.insert(
      'nas_file_ops',
      Array.from({ length: 3 }, (_, i) => ({
        event_time: taipeiStr(BASE_MS + i * 1000),
        received_at: new Date(NOW_MS).toISOString(),
        host: HOST,
        protocol: 'smb',
        action: 'delete',
        account: 'DEMO\\int-user01',
        account_type: 'ad',
        src_ip: '::ffff:192.0.2.88',
        share: 'INT-SHARE',
        path: `/dir/f${i}.txt`,
        path_to: '',
        ext: 'txt',
        ext_to: '',
        is_dir: 0,
        file_size_bytes: 128,
        seq_id: 950 + i,
        sensitive: 1,
        parse_ver: 1,
      })),
      `ns8-int-fo-${tokSuffix}`,
    );

    // 寫一筆 Redis 主機接收狀態
    rClient = new Redis(REDIS_URL);
    const recv = createNasReceiverRedis(rClient);
    await recv.writeMessage({
      stream: 'events',
      host: HOST,
      receivedAt: new Date(NOW_MS).toISOString(),
      raw: `<14>1 ${new Date(NOW_MS).toISOString()} ${HOST} Connection - - - test`,
      truncated: false,
      nowMs: NOW_MS,
    });

    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-int-'));
    app = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dataDir }),
      {
        nas: {
          reader: createNasChReader(readerCfg),
          status: connectNasStatusRedis(REDIS_URL),
          now: () => NOW_MS + 30_000,
        },
      },
    );
  });

  after(async () => {
    await app.close();
    await rClient.quit();
    jwks.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('API 查詢、分頁、規則發現與 Redis 狀態正常運作', async () => {
    const get = (url: string) => app.inject({ url, headers: { 'x-internal-token': token } });

    const st = await get('/v1/nas/status');
    assert.equal(st.statusCode, 200);
    assert.equal(st.json().redisAvailable, true);
    assert.ok(st.json().hosts.some((h: { host: string }) => h.host === HOST));

    const ov = await get('/v1/nas/overview?hours=24');
    assert.equal(ov.statusCode, 200);
    assert.ok(ov.json().kpi.failLogins >= 12);
    assert.ok(ov.json().kpi.fileDelete >= 3);

    const hm = await get(`/v1/nas/heatmap?granularity=day&metric=all&date=${D}`);
    assert.equal(hm.statusCode, 200);
    assert.ok(hm.json().cells.length > 0);

    const evPage1 = await get(`/v1/nas/events?host=${HOST}&page=1&pageSize=5`);
    assert.equal(evPage1.statusCode, 200);
    assert.equal(evPage1.json().total, 12);
    assert.equal(evPage1.json().items.length, 5);

    const fo = await get(`/v1/nas/file-ops?host=${HOST}&sensitive=1&page=1&pageSize=10`);
    assert.equal(fo.statusCode, 200);
    assert.equal(fo.json().total, 3);

    const fa = await get(`/v1/nas/file-activities?host=${HOST}`);
    assert.equal(fa.statusCode, 200);
    assert.ok(fa.json().items.some((x: { share: string; opCount: number }) => x.share === 'INT-SHARE' && x.opCount >= 3));

    const findings = await get('/v1/nas/findings?hours=24&rule=NA-1');
    assert.equal(findings.statusCode, 200);
    assert.ok(findings.json().items.some((f: { rule: string; account: string; count: number }) => f.rule === 'NA-1' && f.account === 'int-user01' && f.count >= 12));
  });

  it('2026-12-17:建立 log 候選明細與程式檔彙總查詢在真 ClickHouse 可執行且只回候選', async () => {
    const writer = createClickHouseWriter(writerCfg);
    const acc = `DEMO\\int-create-${randomBytes(3).toString('hex')}`;
    const mkRow = (i: number, p: string, ext: string) => ({
      event_time: taipeiStr(BASE_MS + i * 1000),
      received_at: new Date(NOW_MS).toISOString(),
      host: HOST,
      protocol: 'smb',
      action: 'create',
      account: acc,
      account_type: 'ad',
      src_ip: '::ffff:192.0.2.89',
      share: 'INT-CREATE',
      path: p,
      path_to: '',
      ext,
      ext_to: '',
      is_dir: 0,
      file_size_bytes: 10,
      seq_id: 5000 + i,
      sensitive: 0,
      parse_ver: 1,
    });
    const rows = [
      mkRow(0, 'a/clickme.scf', 'scf'),
      mkRow(1, 'a/invoice\u202Efdp.txt', 'txt'),
      mkRow(2, 'b/HOW_TO_DECRYPT.html', 'html'),
      mkRow(3, 'proj/node_modules/x/index.js', 'js'),
      mkRow(4, 'tools/payload.js', 'js'),
      mkRow(5, 'docs/plain.txt', 'txt'),
      mkRow(6, 'c/q.searchconnector-ms', 'searchconnector-'),
      ...Array.from({ length: 20 }, (_, i) => mkRow(10 + i, `src/m${i}.py`, 'py')),
    ];
    await writer.insert('nas_file_ops', rows, `ns-create-int-${randomBytes(4).toString('hex')}`);

    const reader = createNasChReader(readerCfg);
    const from = BASE_MS - 60_000;
    const to = BASE_MS + 3_600_000;
    const cand = await reader.ruleCreateFileOps!(from, to, {
      riskExts: ['exe', 'js', 'scf', 'searchconnector-ms'],
      packageDirMarkers: ['node_modules/'],
      excludeJsInPackageDir: true,
      ransomNotePatterns: ['HOW_TO_*'],
    });
    const mine = cand.rows.filter((r) => r.account === acc).map((r) => r.path).sort();
    assert.deepEqual(mine, ['a/clickme.scf', 'a/invoice\u202Efdp.txt', 'b/HOW_TO_DECRYPT.html', 'c/q.searchconnector-ms', 'tools/payload.js']);

    const code = await reader.ruleCreateCodeBuckets!(from, to, { codeExts: ['py'], packageDirMarkers: ['node_modules/'] });
    const mineCode = code.rows.filter((r) => r.account === acc);
    assert.equal(mineCode.reduce((sum, r) => sum + r.count, 0), 21);
    assert.equal(mineCode.find((r) => r.ext === 'py')?.count, 20);
  });

  it('唯讀帳號 netops_reader 無法寫入 ClickHouse', async () => {
    const badWriter = createClickHouseWriter(readerCfg);
    await assert.rejects(
      () =>
        badWriter.insert(
          'nas_events',
          [
            {
              event_time: taipeiStr(BASE_MS),
              received_at: new Date(NOW_MS).toISOString(),
              host: HOST,
              app: 'Connection',
              severity: 6,
              category: 'auth',
              action: 'login_ok',
              protocol: 'dsm',
              event_id: '0x0014',
              seq_id: 999,
              account: 'blocked',
              account_type: 'local',
              is_admin: 0,
              src_ip: '::ffff:192.0.2.88',
              target: 'DSM',
              result: 'success',
              message: 'should fail',
              parse_ver: 1,
            },
          ],
          `ro-deny-${randomBytes(4).toString('hex')}`,
        ),
      /ClickHouse HTTP 403|Not enough privileges|readonly/i,
    );
  });

  it('ClickHouse 無法連線時回 503 NETOPS_CLICKHOUSE_UNAVAILABLE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netops-nas-int503-'));
    const downApp = await buildApp(
      loadConfig({ GW_ENV: 'dev', SERVICE_CODE: 'netops-api', GW_JWKS_URL: jwksUrl, LOG_LEVEL: 'silent', NETOPS_DATA_DIR: dir }),
      {
        nas: {
          reader: createNasChReader({ url: 'http://127.0.0.1:1', user: 'netops_reader', password: 'x', timeoutMs: 1000 }),
          status: null,
        },
      },
    );
    try {
      const res = await downApp.inject({ url: '/v1/nas/events', headers: { 'x-internal-token': token } });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().code, 'NETOPS_CLICKHOUSE_UNAVAILABLE');
    } finally {
      await downApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
