/**
 * Syslog 標頭解析(RFC 5424 / RFC 3164)與分流純函式(NS-5;docs/NAS-SYSLOG-PLAN.md §3.1、§3.2、§4.1)。
 * 接收端只做切訊息、驗主機名稱、量大小、分流,不做完整解析(完整解析在 NS-7 netops-ingest)。
 */
import type { NasStreamKind } from '../infra/redis/nas-receiver.js';

export interface ParsedSyslogHeader {
  format: 'rfc5424' | 'rfc3164';
  pri: number;
  hostname: string;
  appName: string;
  message: string;
}

const PRI_RE = /^<(\d{1,3})>/;
const RFC5424_HEAD_RE = /^(\d{1,2}) (\S+) (\S+) (\S+) (\S+) (\S+) (.*)$/s;
// RFC 3164 標準時間: Mmm dd hh:mm:ss(個位數日期可能補空白)或部分設備使用的 ISO 時間
const RFC3164_BSD_RE = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+(\S+)\s+(.*)$/s;
const RFC3164_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+(\S+)\s+(.*)$/s;
const TAG_RE = /^([^\s:[\]]+)(?:\[[^\]]*\])?:\s*(.*)$/s;

/** 分流只檢視訊息前 2 KB,避免長訊息造成不必要掃描成本(M3) */
const CLASSIFY_SCAN_LIMIT = 2048;

/** 跳過 RFC 5424 STRUCTURED-DATA(可能是 "-" 或多個 "[id k=\"v\"]"),回傳 MSG */
function extractRfc5424Message(sdAndMsg: string): string {
  if (sdAndMsg === '-') return '';
  if (sdAndMsg.startsWith('- ')) return sdAndMsg.slice(2);
  if (!sdAndMsg.startsWith('[')) return sdAndMsg;

  let i = 0;
  const n = sdAndMsg.length;
  while (i < n && sdAndMsg[i] === '[') {
    i++;
    let inQuotes = false;
    while (i < n) {
      const ch = sdAndMsg[i]!;
      if (ch === '\\' && inQuotes) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        i++;
        continue;
      }
      if (ch === ']' && !inQuotes) {
        i++;
        break;
      }
      i++;
    }
  }
  if (i < n && sdAndMsg[i] === ' ') return sdAndMsg.slice(i + 1);
  return sdAndMsg.slice(i);
}

/**
 * 解析 RFC 5424 或 RFC 3164 Syslog 標頭,取出 HOSTNAME 與 APP-NAME / TAG。
 * 無法辨識出有效 HOSTNAME(例如空值或 "-")時回傳 null。
 */
export function parseSyslogHeader(raw: string): ParsedSyslogHeader | null {
  const priMatch = PRI_RE.exec(raw);
  if (!priMatch) return null;
  const pri = Number(priMatch[1]);
  if (!Number.isInteger(pri) || pri < 0 || pri > 191) return null;

  const rest = raw.slice(priMatch[0].length);
  if (!rest) return null;

  // 先嘗試 RFC 5424:<PRI>VERSION SP TIMESTAMP SP HOSTNAME SP APP-NAME SP PROCID SP MSGID SP SD [SP MSG]
  const m5424 = RFC5424_HEAD_RE.exec(rest);
  if (m5424) {
    const version = Number(m5424[1]);
    const hostname = m5424[3]!;
    const appName = m5424[4] === '-' ? '' : m5424[4]!;
    const sdAndMsg = m5424[7]!;
    if (version >= 1 && hostname && hostname !== '-') {
      return {
        format: 'rfc5424',
        pri,
        hostname,
        appName,
        message: extractRfc5424Message(sdAndMsg),
      };
    }
  }

  // 再嘗試 RFC 3164 (BSD / ISO timestamp)
  const m3164 = RFC3164_BSD_RE.exec(rest) ?? RFC3164_ISO_RE.exec(rest);
  if (m3164) {
    const hostname = m3164[1]!;
    const body = m3164[2]!;
    if (!hostname || hostname === '-') return null;
    const tagMatch = TAG_RE.exec(body);
    const appName = tagMatch ? tagMatch[1]! : '';
    const message = tagMatch ? tagMatch[2]! : body;
    return {
      format: 'rfc3164',
      pri,
      hostname,
      appName,
      message,
    };
  }

  return null;
}

/**
 * DSM 明確屬於檔案傳輸日誌的 APP-NAME(不分大小寫;審查建議 4:移除 smbd/ftpd/afpd/webdav 等會記登入事件的推測 daemon,
 * 確保認不出來的登入與連線事件保守進 events)。
 * TODO(NS-2): 群暉 DSM 7.3.2-86009 Update 1 的實際 syslog 原文尚未取得〔待實測〕,
 * NS-6 接通並擷取樣本後,在 NS-2 依實測的 APP-NAME 與訊息格式回來校對修正。
 */
const FILE_TRANSFER_APPS = new Set([
  'winfileservice',
  'synologyfilestation',
  'filestation',
  'filetransfer',
  'synologd-filetransfer',
]);

/** 單純無回溯的檔案動作比對(不含連續 .* ;M3) */
const FILE_EVENT_RE = /\bevent:\s*(?:delete|rename|write|create|move|read)\b/;

/**
 * 線性時間比對檔案傳輸日誌特徵(只檢視前 2 KB,使用 indexOf 避免 ReDoS;M3)。
 * TODO(NS-2): 取得 DSM 7.3.2 實測樣本後修正此比對條件。
 */
function hasFileTransferFeature(message: string): boolean {
  const head = message.slice(0, CLASSIFY_SCAN_LIMIT).toLowerCase();

  // 1. 明確含 "file transfer" 標記
  if (head.includes('file transfer')) return true;

  // 2. 依規劃書 §2.4 畫面欄位順序: File/Folder → File size → File name
  const ffIdx = head.indexOf('file/folder');
  if (ffIdx !== -1) {
    const fsIdx = head.indexOf('file size', ffIdx + 11);
    if (fsIdx !== -1 && head.indexOf('file name', fsIdx + 9) !== -1) {
      return true;
    }
  }

  // 3. Event: Delete/Rename/Write/Create/Move/Read 後面出現路徑欄位
  const evMatch = FILE_EVENT_RE.exec(head);
  if (evMatch) {
    const after = evMatch.index + evMatch[0].length;
    if (
      head.indexOf('path', after) !== -1 ||
      head.indexOf('file name', after) !== -1 ||
      head.indexOf('file/folder', after) !== -1
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 分流純函式:決定寫入 netops:nas:log:files(2 小時)還是 netops:nas:log:events(2 天)。
 * 原則:認不出來的(包含連線、系統、組態、備份、快照、未知格式)一律進 events,寧可進長保留也不誤丟。
 * TODO(NS-2): 取得 DSM 7.3.2 實際 syslog 原文樣本後回來修正。
 */
export function classifyNasStream(parsed: ParsedSyslogHeader): NasStreamKind {
  const app = parsed.appName.trim().toLowerCase();
  if (app && FILE_TRANSFER_APPS.has(app)) return 'files';
  if (hasFileTransferFeature(parsed.message)) return 'files';
  return 'events';
}
