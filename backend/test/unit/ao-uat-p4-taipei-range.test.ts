/**
 * P4(2026-12-11 驗收 docs/archive/test-reports/2026-12-11-ao-3-7-uat.md §4):
 * 從 VPN / AD 頁開事件單,查詢期間 12-05 ~ 12-11 原本變成 12/05 08:00 ~ 12/11 08:00(日期被當 UTC 午夜)。
 * 日期一律以台灣時間(+08:00)解讀,結束日含整天。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseTaipeiTimeRange, prepareEvidencePayload } from '../../src/modules/incident/sources.js';

describe('P4 事件單時間範圍以台灣時間解讀', () => {
  it('parseTaipeiTimeRange:日期取整天、無時區日期時間視為 +08:00、有時區照原樣', () => {
    const d = parseTaipeiTimeRange('2026-12-05');
    assert.ok(d);
    assert.equal(new Date(d.start).toISOString(), '2026-12-04T16:00:00.000Z');
    assert.equal(new Date(d.end).toISOString(), '2026-12-05T15:59:59.999Z');
    const naive = parseTaipeiTimeRange('2026-12-05 10:00:00');
    assert.equal(new Date(naive!.start).toISOString(), '2026-12-05T02:00:00.000Z');
    const zoned = parseTaipeiTimeRange('2026-12-05T10:00:00Z');
    assert.equal(new Date(zoned!.start).toISOString(), '2026-12-05T10:00:00.000Z');
    assert.equal(parseTaipeiTimeRange('not-a-date'), null);
    assert.equal(parseTaipeiTimeRange(''), null);
  });

  it('ad-object 證據 data.from / data.to = 12-05 ~ 12-11 → 12-05 00:00 ~ 12-11 23:59:59.999(台灣時間)', () => {
    const p = prepareEvidencePayload({
      source: 'ad-object',
      kind: 'vpn-review',
      data: { checkType: 'unused-authorized', account: 'S123456', from: '2026-12-05', to: '2026-12-11' },
    });
    assert.equal(p.eventFrom, '2026-12-04T16:00:00.000Z');
    assert.equal(p.eventTo, '2026-12-11T15:59:59.999Z');
  });

  it('明確帶 eventFrom / eventTo 時優先使用', () => {
    const p = prepareEvidencePayload({
      source: 'ad-object',
      kind: 'vpn-review',
      data: { from: '2026-12-05', to: '2026-12-11' },
      eventFrom: '2026-12-06T01:00:00.000Z',
      eventTo: '2026-12-06T02:00:00.000Z',
    });
    assert.equal(p.eventFrom, '2026-12-06T01:00:00.000Z');
    assert.equal(p.eventTo, '2026-12-06T02:00:00.000Z');
  });
});
