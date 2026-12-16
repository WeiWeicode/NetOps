/**
 * 群暉 NAS ClickHouse 原始表 TTL 保留天數共用驗證(NS-8 / !335 審查意見 M3 / NS-10 §3.1)。
 * netops-api(config.ts)與 netops-ingest(ingest/config.ts)共用同一份下限與錯誤訊息,避免兩邊漂移。
 * 下限為 2:歸檔只處理 today − (保留天數 − 1) 之前的日子,保留天數 1 會永遠不歸檔。
 */
export const NAS_TTL_MIN_DAYS = 2;
export const NAS_TTL_MAX_DAYS = 3650;

export function parseNasTtlDays(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  makeError: (message: string) => Error,
): number {
  const raw = (env[key] ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n > NAS_TTL_MAX_DAYS) {
    throw makeError(`${key} 必須是 ${NAS_TTL_MIN_DAYS}–${NAS_TTL_MAX_DAYS} 的整數:${raw}`);
  }
  if (n < NAS_TTL_MIN_DAYS) {
    throw makeError(
      `${key} 下限為 ${NAS_TTL_MIN_DAYS}(目前 ${raw}):歸檔只處理 today −(保留天數 − 1)之前的日子,保留天數 1 會永遠不歸檔`,
    );
  }
  return n;
}
