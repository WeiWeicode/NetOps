import { describe, expect, it } from 'vitest';
import { formatElapsed, isEvidenceLinkExpired } from '@/api/incident';

describe('incident 工具函式(IR-2)', () => {
  it('formatElapsed 計算分 / 小時 / 天', () => {
    const t0 = '2026-12-04T00:00:00.000Z';
    expect(formatElapsed(t0, '2026-12-04T00:45:00.000Z')).toBe('45 分');
    expect(formatElapsed(t0, '2026-12-04T03:20:00.000Z')).toBe('3 小時 20 分');
    expect(formatElapsed(t0, '2026-12-06T05:00:00.000Z')).toBe('2 天 5 小時');
  });

  it('isEvidenceLinkExpired 依來源與種類套用 30 天(PA TRAFFIC)與 90 天(PA threat / AD)', () => {
    const now = Date.parse('2026-12-04T00:00:00.000Z');
    // 40 天前:PA log 已過期(> 30 天),PA threat 與 AD 尚未過期(≤ 90 天)
    const d40 = new Date(now - 40 * 86_400_000).toISOString();
    expect(isEvidenceLinkExpired({ source: 'pa', kind: 'log', eventFrom: d40, eventTo: d40, capturedAt: d40 }, now)).toBe(true);
    expect(isEvidenceLinkExpired({ source: 'pa', kind: 'threat', eventFrom: d40, eventTo: d40, capturedAt: d40 }, now)).toBe(false);
    expect(isEvidenceLinkExpired({ source: 'ad', kind: 'account', eventFrom: d40, eventTo: d40, capturedAt: d40 }, now)).toBe(false);

    // 100 天前:AD 也過期
    const d100 = new Date(now - 100 * 86_400_000).toISOString();
    expect(isEvidenceLinkExpired({ source: 'ad', kind: 'account', eventFrom: d100, eventTo: d100, capturedAt: d100 }, now)).toBe(true);
  });
});
