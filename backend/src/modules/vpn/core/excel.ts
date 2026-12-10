/**
 * VPN 統計與連線明細串流 Excel 產生器(VP-3;docs/VPN-REPORT-PLAN.md §5.5;V3-M2、V3-M3、V3-L4):
 *   - 4 張工作表:① 摘要 ② 每人統計 ③ 每日統計(期間 > 62 天改為「每月統計」) ④ 連線明細
 *   - 使用 ExcelJS.stream.xlsx.WorkbookWriter 逐列 commit,降低記憶體占用並加速大量列匯出
 *   - 資安規定(VP-2 交接):
 *       1. 儲存格一律純文字字串,不寫任何公式或超連結
 *       2. 所有來自 PA 的字串經 safeExcelText 防護(去 \p{Cf}、擋 = + - @ ＝ ＋ － ＠、Tab、CR)
 *       3. 時數以小時、小數 2 位;時間用台灣時間
 *       4. 檔名由伺服器產生 vpn-YYYYMMDD-YYYYMMDD.xlsx(只含數字與 -)
 */
import { PassThrough, type Writable } from 'node:stream';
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
  open: '目前在線(尚未計入時數)',
};

/** 伺服器端產生安全檔名(只含 vpn-、數字與 -) */
export function vpnExcelFilename(from: string, to: string): string {
  const f = from.replace(/[^0-9]/g, '').slice(0, 8);
  const t = to.replace(/[^0-9]/g, '').slice(0, 8);
  return `vpn-${f}-${t}.xlsx`;
}

const fmtHours = (h: number | null) => (h === null ? '' : h.toFixed(2));
const fmtInt = (n: number | null) => (n === null ? '' : String(Math.round(n)));

/** 新增並立即 commit 一列純文字儲存格(不讓 ExcelJS 推斷公式或超連結) */
function commitTextRow(
  sheet: ExcelJS.Worksheet,
  values: readonly string[],
  opts: boolean | { header?: boolean; wrapText?: boolean } = false,
): void {
  const { header = false, wrapText = false } = typeof opts === 'boolean' ? { header: opts } : opts;
  const row = sheet.addRow(values.map((v) => String(v)));
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.value = String(values[colNumber - 1] ?? '');
    cell.numFmt = '@';
    if (header) {
      cell.font = { bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
    }
    if (wrapText) {
      cell.alignment = { wrapText: true, vertical: 'top' };
    }
  });
  row.commit();
}

function deltaText(cur: number | null, prev: number | null, unit: string, decimals = 0): string {
  if (cur === null || prev === null) return '—';
  const diff = cur - prev;
  if (Math.abs(diff) < (decimals > 0 ? 0.005 : 0.5)) return '持平';
  const prefix = diff > 0 ? '▲ ' : '▼ ';
  const body = decimals > 0 ? Math.abs(diff).toFixed(decimals) : String(Math.round(Math.abs(diff)));
  return `${prefix}${body}${unit}`;
}

/** 串流寫入 VPN Excel 到指定 Writable(供 Fastify 回應直出,不將整份 .xlsx 緩衝在記憶體) */
export async function writeVpnExcelToStream(input: VpnExcelInput, stream: Writable): Promise<void> {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  wb.creator = 'NetOps';
  wb.created = new Date(input.generatedAtMs);

  // ① 摘要(說明欄設寬並啟用自動換行，避免第 4、5 列規則與提醒文字被截斷)
  const s1 = wb.addWorksheet('摘要');
  s1.columns = [{ width: 34 }, { width: 64 }, { width: 22 }, { width: 22 }];
  commitTextRow(s1, ['項目', '內容', '', ''], true);
  commitTextRow(s1, ['統計期間', `${input.from} ~ ${input.to}`, '', '']);
  commitTextRow(s1, ['產生時間(台灣時間)', formatTaipeiDateTime(input.generatedAtMs), '', '']);
  commitTextRow(s1, ['統計規則', '排除 24 小時未登出(unknown);人數依帳號去重;時數單位為小時(小數 2 位);平均每次時長僅計已完成連線(不含目前在線)', '', ''], { wrapText: true });
  if (input.meta.openNotCountedNote) {
    commitTextRow(s1, ['在線連線提醒', input.meta.openNotCountedNote, '', ''], { wrapText: true });
  }
  if (input.meta.failuresUnavailable) {
    commitTextRow(s1, ['失敗統計提醒', '失敗統計暫時無法取得（ClickHouse 查詢失敗），登入失敗次數留空不補 0', '', ''], { wrapText: true });
  }
  if (input.meta.incomplete) {
    const notes: string[] = [];
    if (input.meta.partialDays.length) notes.push(`未定案 ${input.meta.partialDays.length} 天`);
    if (input.meta.missingDays.length) notes.push(`缺漏 ${input.meta.missingDays.length} 天`);
    if (input.meta.failedDays.length) notes.push(`日結失敗 ${input.meta.failedDays.length} 天`);
    if (input.meta.nodataDays.length) notes.push(`無原始資料 ${input.meta.nodataDays.length} 天`);
    if (input.meta.failuresUnavailable) notes.push('失敗統計暫時無法取得');
    commitTextRow(s1, ['資料完整度提醒', notes.join('、'), '', ''], { wrapText: true });
  } else {
    commitTextRow(s1, ['資料完整度', '完整', '', '']);
  }
  commitTextRow(s1, ['', '', '', '']);
  commitTextRow(s1, ['指標', '本期', '上一期', '變化'], true);
  const { metrics: m, prev: p } = input;
  const avgCurHours = m.avgDurationMin / 60;
  const avgPrevHours = p ? p.avgDurationMin / 60 : null;
  commitTextRow(s1, ['使用人數(去重)', fmtInt(m.users), p ? fmtInt(p.users) : '—', deltaText(m.users, p?.users ?? null, ' 人')]);
  commitTextRow(s1, ['連線次數', fmtInt(m.sessions), p ? fmtInt(p.sessions) : '—', deltaText(m.sessions, p?.sessions ?? null, ' 次')]);
  commitTextRow(s1, ['總使用時數(小時)', fmtHours(m.totalHours), p ? fmtHours(p.totalHours) : '—', deltaText(m.totalHours, p?.totalHours ?? null, ' 小時', 2)]);
  commitTextRow(s1, ['平均每次時長(小時，不含目前在線)', fmtHours(avgCurHours), avgPrevHours !== null ? fmtHours(avgPrevHours) : '—', deltaText(avgCurHours, avgPrevHours, ' 小時', 2)]);
  commitTextRow(s1, ['尖峰同時在線人數', fmtInt(m.peakConcurrent), p ? fmtInt(p.peakConcurrent) : '—', deltaText(m.peakConcurrent, p?.peakConcurrent ?? null, ' 人')]);
  commitTextRow(s1, [
    '登入失敗次數',
    m.failures === null ? '暫時無法取得' : fmtInt(m.failures),
    p ? (p.failures === null ? '暫時無法取得' : fmtInt(p.failures)) : '—',
    deltaText(m.failures, p?.failures ?? null, ' 次'),
  ]);
  s1.commit();

  // ② 每人統計(姓名、部門目前 Gateway 無查詢 API,依企劃 Q5 留空字串)
  const s2 = wb.addWorksheet('每人統計');
  s2.columns = [
    { width: 18 }, { width: 14 }, { width: 16 }, { width: 12 },
    { width: 14 }, { width: 32 }, { width: 22 }, { width: 22 }, { width: 18 },
  ];
  commitTextRow(
    s2,
    ['工號', '姓名', '部門', '連線次數', '總時數(小時)', '平均每次時長(小時，不含目前在線)', '最早登入', '最晚登出', '非台灣地區登入次數'],
    true,
  );
  for (const u of input.perUser) {
    commitTextRow(s2, [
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
  s2.commit();

  // ③ 每日統計 / 每月統計(> 62 天改為每月一列)
  const s3 = wb.addWorksheet(input.monthly ? '每月統計' : '每日統計');
  s3.columns = [{ width: 14 }, { width: 14 }, { width: 12 }, { width: 16 }, { width: 18 }, { width: 14 }, { width: 18 }];
  commitTextRow(
    s3,
    [input.monthly ? '月份' : '日期', '使用人數', '連線次數', '總時數(小時)', '尖峰同時在線', '登入失敗次數', '資料狀態'],
    true,
  );
  for (const r of input.periodRows) {
    commitTextRow(s3, [
      r.period,
      fmtInt(r.users),
      fmtInt(r.sessions),
      fmtHours(r.totalHours),
      fmtInt(r.peakConcurrent),
      r.failures === null ? (input.meta.failuresUnavailable ? '暫時無法取得' : '') : fmtInt(r.failures),
      r.statusNote,
    ]);
  }
  s3.commit();

  // ④ 連線明細
  const s4 = wb.addWorksheet('連線明細');
  s4.columns = [
    { width: 18 }, { width: 14 }, { width: 16 }, { width: 22 },
    { width: 22 }, { width: 22 }, { width: 14 }, { width: 18 },
    { width: 10 }, { width: 16 }, { width: 16 }, { width: 16 }, { width: 24 },
  ];
  commitTextRow(
    s4,
    ['帳號', '姓名', '部門', '主機名稱', '登入時間', '登出時間', '時長(小時)', '來源 IP', '來源地區', '內網 IP', '用戶端版本', '作業系統', '結束原因'],
    true,
  );
  for (const s of input.sessions) {
    const durHours = s.durationSec !== null ? (s.durationSec / 3600).toFixed(2) : '';
    commitTextRow(s4, [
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
  s4.commit();

  await wb.commit();
}

/** 產生 Buffer 版本(供單元測試驗證工作表內容) */
export async function buildVpnExcelWorkbook(input: VpnExcelInput): Promise<Buffer> {
  const outStream = new PassThrough();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    outStream.on('data', (c: Buffer) => chunks.push(c));
    outStream.on('end', () => resolve(Buffer.concat(chunks)));
    outStream.on('error', reject);
  });
  await writeVpnExcelToStream(input, outStream);
  return done;
}
