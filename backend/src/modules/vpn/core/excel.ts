/**
 * VPN 統計與連線明細 Excel 產生器(VP-3;docs/VPN-REPORT-PLAN.md §5.5):
 *   - 4 張工作表:① 摘要 ② 每人統計 ③ 每日統計(期間 > 62 天改為「每月統計」) ④ 連線明細
 *   - 資安規定(VP-2 交接):
 *       1. 儲存格一律純文字字串,不寫任何公式或超連結
 *       2. 所有來自 PA 的字串經 safeExcelText 防護(去 \p{Cf}、擋 = + - @ ＝ ＋ － ＠、Tab、CR)
 *       3. 時數以小時、小數 2 位;時間用台灣時間
 *       4. 檔名由伺服器產生 vpn-YYYYMMDD-YYYYMMDD.xlsx(只含數字與 -)
 */
import ExcelJS from 'exceljs';
import type { EndReason, VpnSessionRow } from '../../../infra/db/vpn-sessions.js';
import type { VpnDataMeta, VpnKpiBlock, VpnPeriodSummaryRow, VpnPerUserStat } from './analytics.js';
import { formatTaipeiDateTime, safeExcelText } from './sanitize.js';

export interface VpnExcelInput {
  from: string;
  to: string;
  generatedAtMs: number;
  metrics: VpnKpiBlock;
  prev: VpnKpiBlock | null;
  meta: VpnDataMeta;
  perUser: readonly VpnPerUserStat[];
  monthly: boolean;
  periodRows: readonly VpnPeriodSummaryRow[];
  sessions: readonly VpnSessionRow[];
}

const END_REASON_LABEL: Record<EndReason, string> = {
  logout: '正常登出',
  expired: '逾時登出',
  relogin: '重新登入',
  unknown: '未記錄登出(不計時數)',
  open: '目前在線',
};

/** 伺服器端產生安全檔名(只含 vpn-、數字與 -) */
export function vpnExcelFilename(from: string, to: string): string {
  const f = from.replace(/[^0-9]/g, '').slice(0, 8);
  const t = to.replace(/[^0-9]/g, '').slice(0, 8);
  return `vpn-${f}-${t}.xlsx`;
}

const fmtHours = (h: number | null) => (h === null ? '' : h.toFixed(2));
const fmtInt = (n: number | null) => (n === null ? '' : String(Math.round(n)));

/** 新增一列純文字儲存格(不讓 ExcelJS 推斷公式或超連結) */
function appendTextRow(sheet: ExcelJS.Worksheet, values: readonly string[], header = false): void {
  const row = sheet.addRow(values.map((v) => String(v)));
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.value = String(values[colNumber - 1] ?? '');
    cell.numFmt = '@';
    if (header) {
      cell.font = { bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
    }
  });
}

function deltaText(cur: number, prev: number | null, unit: string, decimals = 0): string {
  if (prev === null) return '—';
  const diff = cur - prev;
  if (Math.abs(diff) < (decimals > 0 ? 0.005 : 0.5)) return '持平';
  const prefix = diff > 0 ? '▲ ' : '▼ ';
  const body = decimals > 0 ? Math.abs(diff).toFixed(decimals) : String(Math.round(Math.abs(diff)));
  return `${prefix}${body}${unit}`;
}

export async function buildVpnExcelWorkbook(input: VpnExcelInput): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'NetOps';
  wb.created = new Date(input.generatedAtMs);

  // ① 摘要
  const s1 = wb.addWorksheet('摘要');
  s1.columns = [{ width: 24 }, { width: 22 }, { width: 22 }, { width: 22 }];
  appendTextRow(s1, ['項目', '內容', '', ''], true);
  appendTextRow(s1, ['統計期間', `${input.from} ~ ${input.to}`, '', '']);
  appendTextRow(s1, ['產生時間(台灣時間)', formatTaipeiDateTime(input.generatedAtMs), '', '']);
  appendTextRow(s1, ['統計規則', '排除 24 小時未登出(unknown);人數依帳號去重;時數單位為小時(小數 2 位)', '', '']);
  if (input.meta.incomplete) {
    const notes: string[] = [];
    if (input.meta.partialDays.length) notes.push(`未定案 ${input.meta.partialDays.length} 天`);
    if (input.meta.missingDays.length) notes.push(`缺漏 ${input.meta.missingDays.length} 天`);
    if (input.meta.failedDays.length) notes.push(`日結失敗 ${input.meta.failedDays.length} 天`);
    if (input.meta.nodataDays.length) notes.push(`無原始資料 ${input.meta.nodataDays.length} 天`);
    appendTextRow(s1, ['資料完整度提醒', notes.join('、'), '', '']);
  } else {
    appendTextRow(s1, ['資料完整度', '完整', '', '']);
  }
  appendTextRow(s1, ['', '', '', '']);
  appendTextRow(s1, ['指標', '本期', '上一期', '變化'], true);
  const { metrics: m, prev: p } = input;
  const avgCurHours = m.avgDurationMin / 60;
  const avgPrevHours = p ? p.avgDurationMin / 60 : null;
  appendTextRow(s1, ['使用人數(去重)', fmtInt(m.users), p ? fmtInt(p.users) : '—', deltaText(m.users, p?.users ?? null, ' 人')]);
  appendTextRow(s1, ['連線次數', fmtInt(m.sessions), p ? fmtInt(p.sessions) : '—', deltaText(m.sessions, p?.sessions ?? null, ' 次')]);
  appendTextRow(s1, ['總使用時數(小時)', fmtHours(m.totalHours), p ? fmtHours(p.totalHours) : '—', deltaText(m.totalHours, p?.totalHours ?? null, ' 小時', 2)]);
  appendTextRow(s1, ['平均每次時長(小時)', fmtHours(avgCurHours), avgPrevHours !== null ? fmtHours(avgPrevHours) : '—', deltaText(avgCurHours, avgPrevHours, ' 小時', 2)]);
  appendTextRow(s1, ['尖峰同時在線人數', fmtInt(m.peakConcurrent), p ? fmtInt(p.peakConcurrent) : '—', deltaText(m.peakConcurrent, p?.peakConcurrent ?? null, ' 人')]);
  appendTextRow(s1, ['登入失敗次數', fmtInt(m.failures), p ? fmtInt(p.failures) : '—', deltaText(m.failures, p?.failures ?? null, ' 次')]);

  // ② 每人統計(姓名、部門目前 Gateway 無查詢 API,依企劃 Q5 留空字串)
  const s2 = wb.addWorksheet('每人統計');
  s2.columns = [
    { width: 18 }, { width: 14 }, { width: 16 }, { width: 12 },
    { width: 14 }, { width: 16 }, { width: 22 }, { width: 22 }, { width: 18 },
  ];
  appendTextRow(
    s2,
    ['工號', '姓名', '部門', '連線次數', '總時數(小時)', '平均每次時長(小時)', '最早登入', '最晚登出', '非台灣地區登入次數'],
    true,
  );
  for (const u of input.perUser) {
    appendTextRow(s2, [
      safeExcelText(u.account),
      safeExcelText(u.name),
      safeExcelText(u.department),
      fmtInt(u.sessions),
      fmtHours(u.totalHours),
      fmtHours(u.avgDurationHours),
      u.earliestLogin,
      u.latestLogout,
      fmtInt(u.nonTwCount),
    ]);
  }

  // ③ 每日統計 / 每月統計(> 62 天改為每月一列)
  const s3 = wb.addWorksheet(input.monthly ? '每月統計' : '每日統計');
  s3.columns = [{ width: 14 }, { width: 14 }, { width: 12 }, { width: 16 }, { width: 18 }, { width: 14 }, { width: 18 }];
  appendTextRow(
    s3,
    [input.monthly ? '月份' : '日期', '使用人數', '連線次數', '總時數(小時)', '尖峰同時在線', '登入失敗次數', '資料狀態'],
    true,
  );
  for (const r of input.periodRows) {
    appendTextRow(s3, [
      r.period,
      fmtInt(r.users),
      fmtInt(r.sessions),
      fmtHours(r.totalHours),
      fmtInt(r.peakConcurrent),
      fmtInt(r.failures),
      r.statusNote,
    ]);
  }

  // ④ 連線明細
  const s4 = wb.addWorksheet('連線明細');
  s4.columns = [
    { width: 18 }, { width: 14 }, { width: 16 }, { width: 22 },
    { width: 22 }, { width: 22 }, { width: 14 }, { width: 18 },
    { width: 10 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 22 },
  ];
  appendTextRow(
    s4,
    ['帳號', '姓名', '部門', '主機名稱', '登入時間', '登出時間', '時長(小時)', '來源 IP', '來源地區', '內網 IP', '用戶端版本', '作業系統', '結束原因'],
    true,
  );
  for (const s of input.sessions) {
    const durHours = s.durationSec !== null ? (s.durationSec / 3600).toFixed(2) : '';
    appendTextRow(s4, [
      safeExcelText(s.account),
      '',
      '',
      safeExcelText(s.machine),
      formatTaipeiDateTime(s.loginAt),
      s.logoutAt !== null ? formatTaipeiDateTime(s.logoutAt) : '',
      durHours,
      safeExcelText(s.publicIp),
      safeExcelText(s.region),
      safeExcelText(s.privateIp),
      safeExcelText(s.clientVer),
      safeExcelText(s.os),
      END_REASON_LABEL[s.endReason] ?? safeExcelText(s.endReason),
    ]);
  }

  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}
