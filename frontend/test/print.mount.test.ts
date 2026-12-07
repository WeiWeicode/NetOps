// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterPrint, isPrinting, leavePrint, onPrintChange } from '@/ui/print';

describe('列印模式(B10)', () => {
  afterEach(() => leavePrint());

  it('列印前切淺色、扁平並通知圖表重新量尺寸;列印後還原原本的主題', () => {
    const d = document.documentElement;
    d.dataset.theme = 'dark';
    d.dataset.style = 'glass';
    const fit = vi.fn();
    const off = onPrintChange(fit);

    enterPrint();
    expect(isPrinting()).toBe(true);
    expect(d.dataset.theme).toBe('light');
    expect(d.dataset.style).toBe('flat');
    expect(d.dataset.printing).toBe('1');
    expect(fit).toHaveBeenCalledTimes(1);

    // 重複觸發(beforeprint 與 print media change 都會來)不重複保存,避免把 light 當成原本的主題
    enterPrint();
    expect(fit).toHaveBeenCalledTimes(1);

    leavePrint();
    expect(isPrinting()).toBe(false);
    expect(d.dataset.theme).toBe('dark');
    expect(d.dataset.style).toBe('glass');
    expect(d.dataset.printing).toBeUndefined();
    expect(fit).toHaveBeenCalledTimes(2);

    off();
    enterPrint();
    expect(fit).toHaveBeenCalledTimes(2);
  });

  it('原本沒有設定 data-theme / data-style 時,列印後移除而不是留在 light / flat', () => {
    const d = document.documentElement;
    delete d.dataset.theme;
    delete d.dataset.style;
    enterPrint();
    expect(d.dataset.theme).toBe('light');
    leavePrint();
    expect(d.dataset.theme).toBeUndefined();
    expect(d.dataset.style).toBeUndefined();
  });
});
