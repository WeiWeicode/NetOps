/**
 * AD 事件 Stream 筆數上限(真 Redis;INT_REDIS_URL,只連本機一次性容器)。用 db 1,不影響其他整合測試的鍵。
 * 起因:2026-12-21 AD 4776 暴量塞滿 netops-redis,PA log 被丟。
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { AD_KEYS, createAdReceiverRedis, type AdStreamEvent } from '../../src/infra/redis/ad-receiver.js';
import { createIngestRedis } from '../../src/infra/redis/ingest.js';

const REDIS_URL = process.env.INT_REDIS_URL ?? '';
if (!/^redis:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(REDIS_URL)) throw new Error('整合測試只連本機一次性容器:請設定 INT_REDIS_URL(127.0.0.1)');

const DC = 'IT-CAP';
const CAP = 1000;
const batch = (from: number, n = 500): AdStreamEvent[] =>
  Array.from({ length: n }, (_, i) => ({ channel: 'Security', logEpoch: 0, recordId: from + i, json: JSON.stringify({ recordId: from + i }) }));

describe('AD 事件 Stream 筆數上限', () => {
  let redis: Redis;
  before(async () => {
    redis = new Redis(REDIS_URL, { db: 1 });
    await redis.flushdb();
  });
  after(async () => {
    await redis.flushdb();
    await redis.quit();
  });

  it('暴量時 Stream 維持在上限附近、刪最舊的;去重水位照常;沒讀到就被刪的會記成缺口', async () => {
    const recv = createAdReceiverRedis(redis, { eventsMaxLen: CAP });
    const ingest = createIngestRedis(redis);
    await ingest.ensureGroup('ad');
    const first = (await ingest.readNew(['ad'], 10, 10)).ad ?? [];
    assert.equal(first.length, 0);

    assert.equal((await recv.acceptEvents(DC, batch(1))).accepted, 500);
    assert.equal(await redis.xlen(AD_KEYS.log), 500, '沒超過上限不刪');
    const read = (await ingest.readNew(['ad'], 500, 10)).ad ?? [];
    await ingest.ack('ad', read.map((e) => e.id));

    for (let i = 1; i < 20; i++) assert.equal((await recv.acceptEvents(DC, batch(1 + i * 500))).accepted, 500);
    const len = await redis.xlen(AD_KEYS.log);
    // MAXLEN ~ 以整個節點(預設 100 筆)為單位刪,可能多留一個節點
    assert.ok(len >= CAP && len <= CAP + 100, `len=${len}`);
    const [last] = await redis.xrevrange(AD_KEYS.log, '+', '-', 'COUNT', 1);
    assert.equal(JSON.parse(last![1][1]!).recordId, 10_000, '保留最新的');

    const again = await recv.acceptEvents(DC, batch(9501));
    assert.deepEqual([again.accepted, again.duplicates], [0, 500], '被刪的事件不影響去重');

    const gap = await ingest.detectGap('ad');
    assert.equal(gap?.kind, 'undelivered-trimmed');
    assert.equal(gap?.missed, 10_000 - 500 - len);
  });
});
