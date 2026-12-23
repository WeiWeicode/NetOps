/**
 * 期間內的 log 完整度(流量總覽提示用):只讀存檔,不查 ClickHouse、FTP、Redis。
 *   gaps:FTP 對帳發現、還沒補齊的日子(只含 TRAFFIC);今天要到隔天 08:10 對帳後才會有
 *   drops:收集器丟棄 log 的期間(drop-monitor.ts;含所有類型)
 */
import type { PaStore } from '../../infra/store/pa.js';
import { dayOut, taipeiDayStartMs, taipeiText } from '../../shared/time.js';
import type { ReconDay } from './reconcile.js';

const DAY_MS = 86_400_000;

export interface DataQuality {
  gaps: { day: string; missing: number; ratio: number }[];
  /** trafficBackfilled:這段期間每一天的連線紀錄都已對帳無缺口(威脅、URL、資料過濾不會補) */
  drops: { from: string; to: string; count: number; ongoing: boolean; trafficBackfilled: boolean }[];
}

/** from、to 為 'yyyy/MM/dd'(含當天) */
export function dataQuality(store: Pick<PaStore, 'readRecon' | 'loadDrops'>, from: string, to: string): DataQuality {
  const start = taipeiDayStartMs(from);
  const end = taipeiDayStartMs(to) + DAY_MS;
  const dayOf = (ms: number) => taipeiText(ms).slice(0, 10);
  const recon = (day: string) => store.readRecon<ReconDay>(day.replace(/\//g, ''));

  const gaps: DataQuality['gaps'] = [];
  for (let t = start; t < end; t += DAY_MS) {
    const r = recon(dayOf(t));
    if (r?.status !== 'gap') continue;
    const ftp = r.hours.reduce((a, h) => a + h.ftp, 0);
    const missing = r.hours.reduce((a, h) => a + (h.status === 'gap' ? h.ftp - h.ch : 0), 0);
    gaps.push({ day: dayOut(r.day), missing, ratio: ftp ? missing / ftp : 0 });
  }

  const st = store.loadDrops();
  const windows = st?.windows ?? [];
  const drops = windows
    .map((w, i) => ({ w, ongoing: Boolean(st?.active) && i === windows.length - 1 }))
    .filter(({ w }) => w.from < end && w.to >= start)
    .map(({ w, ongoing }) => {
      let ok = !ongoing;
      for (let t = taipeiDayStartMs(dayOf(w.from)); ok && t <= w.to; t += DAY_MS) ok = recon(dayOf(t))?.status === 'ok';
      return { from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString(), count: w.count, ongoing, trafficBackfilled: ok };
    });
  return { gaps, drops };
}
