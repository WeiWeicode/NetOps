import { describe, expect, it } from 'vitest';
import { evidenceDigest, formatElapsed, isEvidenceLinkExpired } from '@/api/incident';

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

describe('evidenceDigest:證據快照摘要(B4)', () => {
  it('取出來源、時間範圍(台灣時間)與查詢條件,空值條件略過', () => {
    const d = evidenceDigest({
      source: 'pa',
      kind: 'threat',
      eventFrom: '2026-12-01T00:00:00Z',
      eventTo: '2026-12-01T02:00:00Z',
      data: { from: 'x', to: 'y', query: { type: 'threat', src: '10.0.0.1', ports: [80, 443], empty: '', none: null } },
    });
    expect(d.source).toBe('PA-560 · threat');
    // 以台灣時間顯示 eventFrom ~ eventTo(UTC 00:00 → 台灣 08:00),不用 data.from/to
    expect(d.timeRange).toMatch(/2026.12.01.*08:00.* ~ .*10:00/);
    expect(d.timeRange).not.toContain('x');
    expect(d.conditions).toEqual([
      { key: 'type', value: 'threat' },
      { key: 'src', value: '10.0.0.1' },
      { key: 'ports', value: '80, 443' },
    ]);
  });

  it('沒有 eventFrom/eventTo 時改用 data.from/to;沒有 query 時條件為空', () => {
    const d = evidenceDigest({ source: 'ad', kind: '', eventFrom: null, eventTo: null, data: { from: '2026-12-01', to: '2026-12-03' } });
    expect(d.source).toBe('AD 網域');
    expect(d.timeRange).toBe('2026-12-01 ~ 2026-12-03');
    expect(d.conditions).toEqual([]);
    const none = evidenceDigest({ source: 'pa', kind: 'traffic', eventFrom: null, eventTo: null, data: {} });
    expect(none.timeRange).toBe('—');
  });

  it('endpoint 來源:連結不因天數過期,摘要抽出電腦與更新合規資訊', () => {
    const now = Date.parse('2026-12-08T00:00:00.000Z');
    const old = new Date(now - 200 * 86_400_000).toISOString();
    expect(isEvidenceLinkExpired({ source: 'endpoint', kind: 'winupdate', eventFrom: old, eventTo: old, capturedAt: old }, now)).toBe(false);

    const d = evidenceDigest({
      source: 'endpoint',
      kind: 'winupdate',
      eventFrom: null,
      eventTo: null,
      data: {
        serial: 'ser-1',
        computerName: 'IT-PC01',
        ip: '10.10.112.15',
        userName: '王小明',
        department: '資訊部',
        osProduct: 'Windows 10 Pro',
        osVersion: '22H2',
        osBuild: '19045.6456',
        supportEnd: '2025-10-14',
        lastOsUpdate: '2025-11-11',
        statusLabel: '停止支援',
      },
    });
    expect(d.source).toBe('SmartIT 端點電腦 · winupdate');
    expect(d.conditions).toEqual([
      { key: '電腦', value: 'IT-PC01' },
      { key: 'IP', value: '10.10.112.15' },
      { key: '使用者', value: '王小明' },
      { key: '部門', value: '資訊部' },
      { key: '作業系統', value: 'Windows 10 Pro' },
      { key: '版本', value: '22H2' },
      { key: '組建', value: '19045.6456' },
      { key: '支援期限', value: '2025-10-14' },
      { key: '最後 OS 更新', value: '2025-11-11' },
      { key: '更新狀態', value: '停止支援' },
    ]);
  });
});
