/**
 * 列印 / 另存 PDF(B10;企劃 §4.8、§7:A4 橫式、淺色、無選單、圖表不被切半)。
 * 版面規則在 styles/base.css 的 @media print;這裡只處理 CSS 做不到的兩件事:
 *   1. 列印前暫時切成淺色、扁平風格(token 由 data-theme / data-style 決定,CSS 無法在列印時改選擇器),列印後還原
 *   2. 通知圖表在列印版面重新量尺寸並立即重繪(onPrintChange,GEChart 使用)
 */
type Listener = () => void;

const listeners = new Set<Listener>();
let printing = false;
/** 列印前的 data-theme / data-style;undefined = 原本沒有設定,列印後要移除而不是留著 light / flat */
let saved: { theme: string | undefined; style: string | undefined } | null = null;

/** 目前是否在列印流程中(beforeprint ~ afterprint) */
export function isPrinting(): boolean {
  return printing;
}

/** 列印開始 / 結束、列印版面套用時呼叫(圖表重新量尺寸用);回傳取消函式 */
export function onPrintChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) fn();
}

export function enterPrint(): void {
  if (printing) return;
  printing = true;
  const d = document.documentElement;
  saved = { theme: d.dataset.theme, style: d.dataset.style };
  d.dataset.theme = 'light';
  d.dataset.style = 'flat';
  d.dataset.printing = '1';
  notify();
}

export function leavePrint(): void {
  if (!printing) return;
  printing = false;
  const d = document.documentElement;
  if (saved) {
    if (saved.theme === undefined) delete d.dataset.theme;
    else d.dataset.theme = saved.theme;
    if (saved.style === undefined) delete d.dataset.style;
    else d.dataset.style = saved.style;
  }
  delete d.dataset.printing;
  saved = null;
  notify();
}

let installed = false;

/** 安裝一次(ui 套件 install 時呼叫) */
export function installPrintMode(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('beforeprint', enterPrint);
  window.addEventListener('afterprint', leavePrint);
  // Chrome 在套用列印版面時才觸發 print media 變化;此時重新量尺寸才會拿到 A4 的寬度
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
  mq?.addEventListener?.('change', (e) => {
    if (e.matches) {
      enterPrint();
      notify();
    } else {
      leavePrint();
    }
  });
}
