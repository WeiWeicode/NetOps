/**
 * Syslog 標頭解析(RFC 5424 / RFC 3164)與分流純函式(NS-5 / NS-2;docs/NAS-SYSLOG-PLAN.md §3.1、§3.2、§4.1、docs/NAS-SYSLOG-PARSING.md)。
 * 接收端只做切訊息、驗主機名稱、量大小、分流,不做完整解析(完整解析在 NS-7 netops-ingest)。
 */
import type { NasStreamKind } from '../infra/redis/nas-receiver.js';

export interface ParsedSyslogHeader {
  format: 'rfc5424' | 'rfc3164';
  pri: number;
  hostname: string;
  appName: string;
  /** RFC 5424 [synolog@6574 ...] 的 synotype 參數(無則為空字串) */
  synotype: string;
  message: string;
}

const PRI_RE = /^<(\d{1,3})>/;
const RFC5424_HEAD_RE = /^(\d{1,2}) (\S+) (\S+) (\S+) (\S+) (\S+) (.*)$/s;
// RFC 3164 標準時間: Mmm dd hh:mm:ss(個位數日期可能補空白)或部分設備使用的 ISO 時間
const RFC3164_BSD_RE = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+(\S+)\s+(.*)$/s;
const RFC3164_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+(\S+)\s+(.*)$/s;
const TAG_RE = /^([^\s:[\]]+)(?:\[[^\]]*\])?:\s*(.*)$/s;

/** 單一 [synolog@6574 ...] SD 元素內部參數掃描的字元上限(M3;外層找 MSG 起點則受 NAS_MAX_MESSAGE_BYTES 上限限制) */
const SD_PARAM_SCAN_LIMIT = 2048;

const SYNOLOG_SD_ID = 'synolog@6574';

/** 剝除 RFC 5424 MSG 開頭常見的 UTF-8 BOM(\uFEFF) */
function stripLeadingBom(s: string): string {
  return s.startsWith('\uFEFF') ? s.slice(1) : s;
}

/**
 * 從單一 SD-ELEMENT 內部(不含外層 [ 與 ])線性掃描 [synolog@6574 ...] 的 synotype 參數。
 * 僅掃描前 SD_PARAM_SCAN_LIMIT 字元、無回溯、正確處理 \" / \\ / \] 跳脫。
 */
function extractSynotypeFromElement(elem: string): string {
  const limit = Math.min(elem.length, SD_PARAM_SCAN_LIMIT);
  let i = 0;
  while (i < limit && elem[i] !== ' ') i++;
  const sdId = elem.slice(0, i).toLowerCase();
  if (sdId !== SYNOLOG_SD_ID) return '';

  while (i < limit) {
    while (i < limit && elem[i] === ' ') i++;
    if (i >= limit) break;

    const keyStart = i;
    while (i < limit && elem[i] !== '=' && elem[i] !== ' ') i++;
    const key = elem.slice(keyStart, i);
    if (i >= limit || elem[i] !== '=' || i + 1 >= limit || elem[i + 1] !== '"') {
      // S5:參數格式不符時直接停止解析,避免跳到空白後落進後方引號值內誤判
      return '';
    }
    i += 2; // 跳過 ="

    let value = '';
    while (i < limit) {
      const ch = elem[i]!;
      if (ch === '\\' && i + 1 < limit) {
        const next = elem[i + 1]!;
        if (key === 'synotype') value += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        break;
      }
      if (key === 'synotype') value += ch;
      i++;
    }
    if (key === 'synotype') return value;
  }
  return '';
}

/** 掃描 RFC 5424 STRUCTURED-DATA(可能是 "-" 或多個 "[id k=\"v\"]"),取出 synotype 與 MSG(去開頭 BOM) */
function extractRfc5424SdAndMessage(sdAndMsg: string): { synotype: string; message: string } {
  if (sdAndMsg === '-') return { synotype: '', message: '' };
  if (sdAndMsg.startsWith('- ')) return { synotype: '', message: stripLeadingBom(sdAndMsg.slice(2)) };
  if (!sdAndMsg.startsWith('[')) return { synotype: '', message: stripLeadingBom(sdAndMsg) };

  let i = 0;
  const n = sdAndMsg.length;
  let synotype = '';
  while (i < n && sdAndMsg[i] === '[') {
    const elemStart = i + 1;
    i++;
    let inQuotes = false;
    let elemEnd = n;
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
        elemEnd = i;
        i++;
        break;
      }
      i++;
    }
    if (!synotype && elemEnd > elemStart) {
      synotype = extractSynotypeFromElement(sdAndMsg.slice(elemStart, elemEnd));
    }
  }
  const rawMsg = i < n && sdAndMsg[i] === ' ' ? sdAndMsg.slice(i + 1) : sdAndMsg.slice(i);
  return { synotype, message: stripLeadingBom(rawMsg) };
}

/**
 * 解析 RFC 5424 或 RFC 3164 Syslog 標頭,取出 HOSTNAME、APP-NAME / TAG、synotype 與 MSG。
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
      const { synotype, message } = extractRfc5424SdAndMessage(sdAndMsg);
      return {
        format: 'rfc5424',
        pri,
        hostname,
        appName,
        synotype,
        message,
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
    const message = stripLeadingBom(tagMatch ? tagMatch[2]! : body);
    return {
      format: 'rfc3164',
      pri,
      hostname,
      appName,
      synotype: '',
      message,
    };
  }

  return null;
}

/** 明確屬於事件流(2 天保留)的 DSM APP-NAME / synotype(不分大小寫;docs/NAS-SYSLOG-PARSING.md §3) */
const EVENT_STREAM_TYPES = new Set(['connection', 'system']);

/**
 * 明確屬於檔案傳輸流(2 小時保留)的 DSM APP-NAME / synotype(不分大小寫;NS-2 需求方 2026-12-15 決定方案 1):
 * 僅認實測確認的 WinFileService,移除 NS-5 推測的其他 APP-NAME 與訊息內文比對,
 * 避免未實測協定或內文含關鍵字的系統事件誤進短保留 files。
 */
const FILE_STREAM_TYPES = new Set(['winfileservice']);

/**
 * 分流純函式:決定寫入 netops:nas:log:files(2 小時)還是 netops:nas:log:events(2 天)。
 * 原則(需求方 2026-12-15 同意方案 1;MR !329 S1):
 *   1. APP-NAME 非空時只看 APP-NAME:WinFileService 進 files;Connection / System 與其他未知值一律保守進 events
 *   2. 僅當 APP-NAME 為空("-")時,才退回看 SD synotype:WinFileService 進 files;Connection / System 與其他一律進 events
 */
export function classifyNasStream(parsed: ParsedSyslogHeader): NasStreamKind {
  const app = parsed.appName.trim().toLowerCase();
  if (app) {
    if (EVENT_STREAM_TYPES.has(app)) return 'events';
    if (FILE_STREAM_TYPES.has(app)) return 'files';
    return 'events';
  }
  const synotype = parsed.synotype.trim().toLowerCase();
  if (synotype) {
    if (EVENT_STREAM_TYPES.has(synotype)) return 'events';
    if (FILE_STREAM_TYPES.has(synotype)) return 'files';
  }
  return 'events';
}
