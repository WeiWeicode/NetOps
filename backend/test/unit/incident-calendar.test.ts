import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCalendarDays } from '../../src/infra/db/incidents.js';

describe('buildCalendarDays:日曆每日統計(B3)', () => {
  // 現在 = 台灣時間 2026-12-07 10:00(UTC 02:00)
  const now = Date.parse('2026-12-07T02:00:00Z');
  const incidents = [
    // 未結案:台灣 12-03 09:00 開立
    { severity: 'high' as const, opened_at: new Date('2026-12-03T01:00:00Z'), resolved_at: null },
    // 已結案:台灣 12-01 開立、12-02 結案
    { severity: 'critical' as const, opened_at: new Date('2026-12-01T03:00:00Z'), resolved_at: new Date('2026-12-02T03:00:00Z') },
  ];

  it('未結案事件單的處理中只算到今天(台灣時間),今天以後 active 為 0 且無嚴重度', () => {
    const days = buildCalendarDays('2026-12', incidents, new Map(), now);
    const byDay = new Map(days.map((d) => [d.day, d]));
    assert.equal(days.length, 31);
    assert.equal(byDay.get('2026-12-02')!.active, 1);
    assert.equal(byDay.get('2026-12-02')!.maxSeverity, 'critical');
    assert.equal(byDay.get('2026-12-03')!.active, 1);
    assert.equal(byDay.get('2026-12-03')!.opened, 1);
    assert.equal(byDay.get('2026-12-07')!.active, 1, '今天仍算處理中');
    assert.equal(byDay.get('2026-12-07')!.maxSeverity, 'high');
    for (const day of ['2026-12-08', '2026-12-15', '2026-12-31']) {
      assert.equal(byDay.get(day)!.active, 0, `${day} 是未來,不算處理中`);
      assert.equal(byDay.get(day)!.maxSeverity, null);
    }
  });

  it('「今天」以台灣時間判斷:UTC 仍是 12-06 時,台灣 12-07 也算今天', () => {
    // 台灣 2026-12-07 00:30 = UTC 2026-12-06 16:30
    const days = buildCalendarDays('2026-12', incidents, new Map(), Date.parse('2026-12-06T16:30:00Z'));
    const byDay = new Map(days.map((d) => [d.day, d]));
    assert.equal(byDay.get('2026-12-07')!.active, 1);
    assert.equal(byDay.get('2026-12-08')!.active, 0);
  });

  it('整個月都在過去時照常計算,整個月都在未來時全部為 0;threatCount 無資料為 null', () => {
    const past = buildCalendarDays('2026-12', incidents, new Map([['2026-12-05', 12]]), Date.parse('2027-01-15T00:00:00Z'));
    assert.equal(past.find((d) => d.day === '2026-12-31')!.active, 1);
    assert.equal(past.find((d) => d.day === '2026-12-05')!.threatCount, 12);
    assert.equal(past.find((d) => d.day === '2026-12-06')!.threatCount, null);
    const future = buildCalendarDays('2027-01', incidents, new Map(), now);
    assert.ok(future.every((d) => d.active === 0 && d.maxSeverity === null));
  });
});
