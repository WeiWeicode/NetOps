// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterPrint, installPrintMode, isPrinting, leavePrint, onPrintChange } from '@/ui/print';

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

  it('N3:暗色主題下觸發瀏覽器 beforeprint / afterprint(例如 Ctrl+P)也會切換並還原', () => {
    installPrintMode();
    const d = document.documentElement;
    d.dataset.theme = 'dark';
    d.dataset.style = 'glass';

    window.dispatchEvent(new Event('beforeprint'));
    expect(isPrinting()).toBe(true);
    expect(d.dataset.theme).toBe('light');
    expect(d.dataset.style).toBe('flat');

    window.dispatchEvent(new Event('afterprint'));
    expect(isPrinting()).toBe(false);
    expect(d.dataset.theme).toBe('dark');
    expect(d.dataset.style).toBe('glass');
  });

  it('N3:base.css 的 @media print 在暗色屬性下仍強制覆寫文字與面板 token 為深色字/白底', async () => {
    const fsMod = 'node:fs/promises';
    const { readFile } = (await import(/* @vite-ignore */ fsMod)) as {
      readFile: (p: string, enc: string) => Promise<string>;
    };
    const baseCss = await readFile('src/ui/styles/base.css', 'utf8');
    const printIdx = baseCss.indexOf('@media print');
    expect(printIdx).toBeGreaterThan(-1);
    const printBlock = baseCss.slice(printIdx);
    expect(printBlock).toContain(":root[data-theme='dark']");
    expect(printBlock).toContain('--text: #0b2233');
    expect(printBlock).toContain('--text-2: #475d6e');
    expect(printBlock).toContain('--text-3: #566b7c');
    expect(printBlock).toContain('--glass: #ffffff');
  });
});
