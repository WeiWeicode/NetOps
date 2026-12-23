/**
 * 補漏工作結束(完成或失敗)的狀態寫入,PA 與 AD 補漏共用。
 * Redis 滿(OOM)或斷線時一直重試到寫成功:狀態沒寫進去就移出執行中清單,工作會永遠停在 running,
 * 對帳以為還在補、不再送(2026-12-22 類似情況讓自動補漏停了一天)。
 * 服務停止前還沒寫成功:留在執行中清單,下次啟動由 failInterrupted 標失敗。
 */
type Log = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export async function settleJob<F>(
  queue: { update(id: string, fields: F): Promise<void>; finish(id: string): Promise<void> },
  id: string,
  fields: F,
  { log, signal, retryMs = 10_000 }: { log: Log; signal: AbortSignal; retryMs?: number },
): Promise<boolean> {
  for (let n = 1; ; n++) {
    try {
      await queue.update(id, fields);
      break;
    } catch (e) {
      if (n === 1) log('warn', '補漏工作狀態寫入失敗(netops-redis),持續重試', { id, error: (e as Error).name });
      if (signal.aborted) return false;
      await new Promise<void>((r) => {
        const done = () => (clearTimeout(t), signal.removeEventListener('abort', done), r());
        const t = setTimeout(done, retryMs);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }
  await queue.finish(id).catch(() => undefined);
  return true;
}
