import { describe, expect, it } from 'vitest';
import { checkDayRange, daysBetween, taipeiEventRange, ymd } from '@/composables/dates';

describe('dates', () => {
  it('daysBetween 含兩端、跨月;格式錯誤回 0', () => {
    expect(daysBetween('2026-11-02', '2026-11-02')).toBe(1);
    expect(daysBetween('2026-10-30', '2026-11-02')).toBe(4);
    expect(daysBetween('2026-11-02', 'x')).toBe(0);
  });
  it('ymd 用本地日期', () => {
    expect(ymd(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});

describe('checkDayRange(安全事件總覽是否送出查詢)', () => {
  it('沒有已分析資料、期間空白:不送出,也不顯示訊息(後端 from 必填,送出會 400)', () => {
    expect(checkDayRange('', '', false, 92)).toEqual({ ok: false, error: '' });
  });
  it('有資料但期間空白:不送出並提示', () => {
    expect(checkDayRange('', '2026-11-02', true, 92)).toEqual({ ok: false, error: '請選擇開始與結束日期' });
  });
  it('開始晚於結束、超過上限:不送出', () => {
    expect(checkDayRange('2026-11-03', '2026-11-02', true, 92).ok).toBe(false);
    expect(checkDayRange('2026-01-01', '2026-11-02', true, 92)).toEqual({ ok: false, error: '期間最長 92 天' });
  });
  it('有效期間:送出', () => {
    expect(checkDayRange('2026-11-01', '2026-11-02', true, 92)).toEqual({ ok: true, error: '' });
  });
});

describe('P4 taipeiEventRange(事件單時間範圍以台灣時間解讀)', () => {
  it('查詢日期 12-05 ~ 12-11:起點 12-05 00:00 +08:00、終點含 12-11 整天', () => {
    const r = taipeiEventRange('2026-12-05', '2026-12-11');
    expect(r).toEqual({ eventFrom: '2026-12-05T00:00:00.000+08:00', eventTo: '2026-12-11T23:59:59.999+08:00' });
    expect(new Date(r.eventFrom!).toISOString()).toBe('2026-12-04T16:00:00.000Z');
    expect(new Date(r.eventTo!).toISOString()).toBe('2026-12-11T15:59:59.999Z');
  });

  it('完整時間照原樣,沒有範圍時回 null(由後端從證據 data 推算)', () => {
    expect(taipeiEventRange('2026-12-05T10:00:00Z', '2026-12-05T11:00:00Z')).toEqual({
      eventFrom: '2026-12-05T10:00:00Z',
      eventTo: '2026-12-05T11:00:00Z',
    });
    expect(taipeiEventRange(null, undefined)).toEqual({ eventFrom: null, eventTo: null });
  });
});
