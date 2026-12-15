/**
 * 群暉 NAS Syslog 解析純函式(NS-7;docs/NAS-SYSLOG-PARSING.md 全文、docs/NAS-SYSLOG-PLAN.md §4.2、NQ4、NQ19、NQ21)。
 * 不依賴 Fastify / Redis / ClickHouse;嚴格 O(n) 線性掃描,無回溯正則,無 ReDoS 風險。
 *
 * 資安必守(NQ19 / NQ21 / PARSING §2):
 *   - DSM 登入成功(event_id="0x0014")的 SD 參數 arg_5 含有登入權杖,解析階段直接丟棄(絕不寫入任何欄位、日誌或錯誤訊息)。
 *   - event_id="0x0004" 的 arg_5="CIFS" 為協定名稱,照 PARSING §3.1 正常解析為 protocol='smb'。
 *   - message 欄位只取剝除 BOM 後的 MSG(截斷 2,000 字),絕不包含原始 SD 參數;畸形 / 截斷輸入的備援訊息同樣剝除 SD 並遮罩權杖。
 */
import { maskNasRaw } from '../nas-receiver/mask.js';
import type { NasIngestLists } from '../infra/store/nas.js';
import { EMPTY_NAS_INGEST_LISTS } from '../infra/store/nas.js';
import { parseIsoTime } from './ad-rows.js';
import { ip, seqno, taipeiText } from './rows.js';

/** 解析器版本(規則改版時遞增,對應 ClickHouse parse_ver) */
export const NAS_PARSE_VER = 1;
/** message 上限(字元數;PLAN §4.2 / PARSING §5) */
export const MAX_NAS_MESSAGE_LEN = 2000;
/** 副檔名上限(字元數;PARSING §4.2) */
export const MAX_NAS_EXT_LEN = 16;
/** 單筆欄位安全上限 */
const MAX_FIELD_LEN = 256;
const MAX_PATH_LEN = 2048;
/** SD 掃描元素與參數上限,防止惡意輸入撐爆記憶體 */
const MAX_SD_ELEMENTS = 16;
const MAX_SD_PARAMS = 64;

/** 事件時間與收到時間容許偏差(未來 1 天、過去 30 天;超出改用收到時間並標 badTime) */
export const NAS_MAX_FUTURE_MS = 86_400_000;
export const NAS_MAX_PAST_MS = 30 * 86_400_000;

export interface NasEventRow extends Record<string, string | number> {
  event_time: string;
  received_at: string;
  host: string;
  app: string;
  severity: number;
  category: string;
  action: string;
  protocol: string;
  event_id: string;
  seq_id: string;
  account: string;
  account_type: string;
  is_admin: number;
  src_ip: string;
  target: string;
  result: string;
  message: string;
  parse_ver: number;
}

export interface NasFileOpRow extends Record<string, string | number> {
  event_time: string;
  received_at: string;
  host: string;
  protocol: string;
  action: string;
  account: string;
  account_type: string;
  src_ip: string;
  share: string;
  path: string;
  path_to: string;
  ext: string;
  ext_to: string;
  is_dir: number;
  file_size_bytes: number;
  seq_id: string;
  sensitive: number;
  parse_ver: number;
}

export interface NasFileReadStageRow extends Record<string, string | number> {
  event_time: string;
  host: string;
  account: string;
  src_ip: string;
  share: string;
  path: string;
  ext: string;
  is_dir: number;
}

export type ParsedNasSyslog =
  | {
      kind: 'event';
      row: NasEventRow;
      badTime: boolean;
      parseError: boolean;
    }
  | {
      kind: 'file';
      row: NasFileOpRow;
      /** true → 存 nas_file_ops(Delete/Rename/Move/Write/Create/Other 與敏感 Read);false → 只進 nas_file_read_stage 彙總(NQ4) */
      storeDetail: boolean;
      readStageRow: NasFileReadStageRow | null;
      badTime: boolean;
      parseError: boolean;
    };

export interface ParseNasInput {
  raw: string;
  /** 接收端白名單正規化後的 NAS 主機名稱(優先使用;PARSING §1) */
  host: string;
  /** 寫入 Redis 的時間(毫秒,取自 receivedAt 或 Stream ID) */
  receivedMs: number;
  /** 來源 Stream('events' | 'files') */
  stream?: 'events' | 'files';
  /** 敏感共用資料夾與管理員帳號清單(來自 nas/config.json;缺漏或空 = 空集合) */
  lists?: NasIngestLists;
}

/** 帳號正規化(PARSING §4.1):含 '\' 為 AD(DOMAIN\user,網域大寫/帳號小寫),不含為本機小寫,空或 '-' 為空 */
export function normalizeNasAccount(raw: string | undefined): { account: string; accountType: 'ad' | 'local' | '' } {
  if (!raw) return { account: '', accountType: '' };
  const s = raw.trim();
  if (!s || s === '-') return { account: '', accountType: '' };
  const slash = s.indexOf('\\');
  if (slash >= 0) {
    const domain = s.slice(0, slash).trim().toUpperCase();
    const user = s.slice(slash + 1).trim().toLowerCase();
    if (!user) return { account: '', accountType: '' };
    return {
      account: (domain ? `${domain}\\${user}` : user).slice(0, MAX_FIELD_LEN),
      accountType: domain ? 'ad' : 'local',
    };
  }
  return { account: s.toLowerCase().slice(0, MAX_FIELD_LEN), accountType: 'local' };
}

/** 協定字串正規化(白名單對應,避免未知 arg_5 原始內容滲入 protocol 欄位) */
export function normalizeNasProtocol(raw: string | undefined): string {
  if (!raw) return '';
  const v = raw.trim().toLowerCase();
  if (v === 'dsm') return 'dsm';
  if (v === 'cifs' || v === 'smb' || v === 'smb2' || v === 'smb2.1' || v === 'smb3') return 'smb';
  if (v === 'ssh') return 'ssh';
  if (v === 'afp') return 'afp';
  if (v === 'ftp' || v === 'ftps') return 'ftp';
  if (v === 'webdav' || v === 'dav') return 'webdav';
  return '';
}

const FSIZE_UNITS: Readonly<Record<string, number>> = {
  byte: 1,
  bytes: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};
const FSIZE_RE = /^(\d+(?:\.\d+)?)\s*(Bytes?|KB|MB|GB|TB)$/i;

/** 解析 WinFileService fsize(PARSING §4.3):NA 或不合法回 -1;1024 進位四捨五入 */
export function parseNasFileSize(raw: string | undefined): number {
  if (!raw) return -1;
  const s = raw.trim();
  if (!s || s.length > 64 || s.toUpperCase() === 'NA') return -1;
  const m = FSIZE_RE.exec(s);
  if (!m) return -1;
  const val = Number(m[1]);
  const mult = FSIZE_UNITS[m[2]!.toLowerCase()];
  if (!Number.isFinite(val) || !mult) return -1;
  const bytes = Math.round(val * mult);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return -1;
  return bytes;
}

/** 萃取副檔名(PARSING §4.2 #3):僅 File 取最後一個 '.' 後小寫(上限 16 字),Folder 或無/開頭/結尾 '.' 為 '' */
export function extractNasExt(relOrFullPath: string, isDir: boolean): string {
  if (isDir || !relOrFullPath) return '';
  const slash = relOrFullPath.lastIndexOf('/');
  const base = slash >= 0 ? relOrFullPath.slice(slash + 1) : relOrFullPath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot >= base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase().slice(0, MAX_NAS_EXT_LEN);
}

function splitShareAndPath(fullPath: string): { share: string; relPath: string } {
  const s = fullPath.startsWith('/') ? fullPath.slice(1) : fullPath;
  if (!s) return { share: '', relPath: '' };
  const idx = s.indexOf('/');
  if (idx < 0) return { share: s.slice(0, MAX_FIELD_LEN), relPath: '' };
  return {
    share: s.slice(0, idx).slice(0, MAX_FIELD_LEN),
    relPath: s.slice(idx + 1).slice(0, MAX_PATH_LEN),
  };
}

export interface SplitNasFnameResult {
  share: string;
  /** 跨共用資料夾 rename / move 時的目的共用資料夾名稱;同資料夾或非改名時為 ''(S2 敏感判斷用) */
  destShare: string;
  path: string;
  pathTo: string;
  ext: string;
  extTo: string;
}

/**
 * 拆分 WinFileService fname(PARSING §4.2):
 *   - rename / move:優先以 ' -> /' 切分(可正確處理檔名含 ' -> ' 的情況);多次出現時優先找 ' -> /<share>/',
 *     仍不唯一取最接近字串中點的 ' -> /';找不到則整段當舊路徑(不丟棄事件)。
 *   - 跨共用資料夾改名/移動:path_to 保留完整目的路徑 '/<newShare>/...',destShare 記目的共用資料夾。
 */
export function splitNasFname(fname: string | undefined, action: string, isDir: boolean): SplitNasFnameResult {
  if (!fname) return { share: '', destShare: '', path: '', pathTo: '', ext: '', extTo: '' };
  const isMoveOrRename = action === 'rename' || action === 'move';
  let oldFull = fname;
  let newFull = '';

  if (isMoveOrRename) {
    const SEP = ' -> /';
    const positions: number[] = [];
    let pos = fname.indexOf(SEP);
    while (pos !== -1) {
      positions.push(pos);
      pos = fname.indexOf(SEP, pos + 1);
    }

    if (positions.length === 1) {
      const idx = positions[0]!;
      oldFull = fname.slice(0, idx);
      newFull = fname.slice(idx + 4); // 保留前導 '/'
    } else if (positions.length > 1) {
      // 嘗試取第一個 '/<share>/' 前綴尋找唯一的 ' -> /<share>/'
      let chosen = -1;
      if (fname.startsWith('/')) {
        const secondSlash = fname.indexOf('/', 1);
        if (secondSlash > 1) {
          const shareSep = ` -> ${fname.slice(0, secondSlash + 1)}`;
          const shareMatches: number[] = [];
          let sp = fname.indexOf(shareSep);
          while (sp !== -1) {
            shareMatches.push(sp);
            sp = fname.indexOf(shareSep, sp + 1);
          }
          if (shareMatches.length === 1) {
            chosen = shareMatches[0]!;
          }
        }
      }
      if (chosen < 0) {
        // 仍不唯一(跨共用資料夾或同名重複):選最接近字串中點的 ' -> /'
        const mid = fname.length / 2;
        chosen = positions[0]!;
        let bestDist = Math.abs(chosen - mid);
        for (let k = 1; k < positions.length; k++) {
          const p = positions[k]!;
          const dist = Math.abs(p - mid);
          if (dist < bestDist) {
            bestDist = dist;
            chosen = p;
          }
        }
      }
      oldFull = fname.slice(0, chosen);
      newFull = fname.slice(chosen + 4);
    }
  }

  const { share, relPath } = splitShareAndPath(oldFull);
  let pathTo = '';
  let destShare = '';
  if (newFull) {
    const prefix = `/${share}/`;
    if (share && newFull.startsWith(prefix)) {
      pathTo = newFull.slice(prefix.length).slice(0, MAX_PATH_LEN);
    } else if (share && newFull === `/${share}`) {
      pathTo = '';
    } else {
      // 跨共用資料夾保留完整目的路徑,並取出目的共用資料夾供敏感判斷(S2)
      pathTo = newFull.slice(0, MAX_PATH_LEN);
      destShare = splitShareAndPath(newFull).share;
    }
  }

  return {
    share,
    destShare,
    path: relPath,
    pathTo,
    ext: extractNasExt(relPath, isDir),
    extTo: newFull ? extractNasExt(pathTo, isDir) : '',
  };
}

interface ParsedRfc5424 {
  severity: number;
  facility: number;
  timestamp: string;
  hostname: string;
  appName: string;
  synolog: Map<string, string> | null;
  meta: Map<string, string> | null;
  msg: string;
  sdMalformed: boolean;
}

/** 剝除開頭 UTF-8 BOM 並截斷至 MAX_NAS_MESSAGE_LEN */
function cleanMsg(s: string): string {
  const noBom = s.startsWith('\uFEFF') ? s.slice(1) : s;
  return noBom.slice(0, MAX_NAS_MESSAGE_LEN);
}

/**
 * 無法解析或 SD 損毀時的安全備援訊息(絕不含 SD 原文或 0x0014 權杖):
 *   1. 先執行 maskNasRaw() 遮罩任何可能殘留的 0x0014 arg_5
 *   2. 若含 UTF-8 BOM(\uFEFF),取 BOM 後段(群暉 MSG 固定在 BOM 後)
 *   3. 否則剝除任何 [...] 區塊與任何 arg_5="..." 片段,再截斷 2,000 字
 */
function safeFallbackMessage(raw: string): string {
  const masked = maskNasRaw(raw);
  const bomIdx = masked.indexOf('\uFEFF');
  if (bomIdx >= 0) {
    return stripAnyArg5Token(masked.slice(bomIdx + 1)).slice(0, MAX_NAS_MESSAGE_LEN);
  }
  // 線性移除所有 [synolog@6574 ...] / [meta ...] 風格的 SD 區塊,避免把 SD 原文寫入 message
  let out = '';
  let i = 0;
  const n = masked.length;
  while (i < n) {
    if (masked[i] === '[' && (masked.startsWith('[synolog@', i) || masked.startsWith('[meta ', i))) {
      i++;
      let inQuotes = false;
      while (i < n) {
        const ch = masked[i]!;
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
      if (i < n && masked[i] === ' ') i++;
      continue;
    }
    out += masked[i]!;
    i++;
    if (out.length >= MAX_NAS_MESSAGE_LEN) break;
  }
  // 最後防禦:若輸入極度畸形導致還有 arg_5="...",清掉值
  return stripAnyArg5Token(out).trim().slice(0, MAX_NAS_MESSAGE_LEN);
}

/** 線性替換殘留的 arg_5="..." 為 arg_5="<redacted>"(僅用於異常備援路徑,O(n) 無回溯) */
function stripAnyArg5Token(s: string): string {
  const needle = 'arg_5="';
  let idx = s.indexOf(needle);
  if (idx === -1) return s;
  let out = '';
  let cursor = 0;
  while (idx !== -1) {
    out += s.slice(cursor, idx + needle.length) + '<redacted>';
    let j = idx + needle.length;
    while (j < s.length) {
      if (s[j] === '\\' && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (s[j] === '"') {
        out += '"';
        j++;
        break;
      }
      j++;
    }
    cursor = j;
    idx = s.indexOf(needle, cursor);
  }
  out += s.slice(cursor);
  return out;
}

/**
 * RFC 5424 線性狀態機解析器(O(n),處理 \" \\ \] 跳脫,支援雙段 SD)。
 * 解析 [synolog@6574 ...] 時立即依 NQ19 丟棄 event_id="0x0014"(或未確認 event_id 且截斷)的 arg_5。
 */
function parseRfc5424(raw: string): ParsedRfc5424 | null {
  const n = raw.length;
  if (n < 15 || raw[0] !== '<') return null;

  // 1. <PRI> (0–191)
  let i = 1;
  let pri = 0;
  let digits = 0;
  while (i < n && raw[i]! >= '0' && raw[i]! <= '9' && digits < 3) {
    pri = pri * 10 + (raw.charCodeAt(i) - 48);
    i++;
    digits++;
  }
  if (digits === 0 || pri > 191 || i >= n || raw[i] !== '>') return null;
  i++;

  // 2. VERSION (>= 1) + SP
  let ver = 0;
  let verDigits = 0;
  while (i < n && raw[i]! >= '0' && raw[i]! <= '9' && verDigits < 2) {
    ver = ver * 10 + (raw.charCodeAt(i) - 48);
    i++;
    verDigits++;
  }
  if (verDigits === 0 || ver < 1 || i >= n || raw[i] !== ' ') return null;
  i++;

  // 3. TIMESTAMP, HOSTNAME, APP-NAME, PROCID, MSGID
  const readToken = (): string | null => {
    const start = i;
    while (i < n && raw[i] !== ' ') i++;
    if (i === start) return null;
    const tok = raw.slice(start, i);
    if (i < n && raw[i] === ' ') i++;
    return tok;
  };

  const timestamp = readToken();
  const hostname = readToken();
  const appName = readToken();
  const procId = readToken();
  const msgId = readToken();
  if (!timestamp || !hostname || !appName || !procId || !msgId) return null;

  let synolog: Map<string, string> | null = null;
  let meta: Map<string, string> | null = null;
  let sdMalformed = false;

  // 4. STRUCTURED-DATA ('-' 或連續 [sd-id k="v" ...])
  if (i < n && raw[i] === '-' && (i + 1 === n || raw[i + 1] === ' ')) {
    i++;
  } else if (i < n && raw[i] === '[') {
    let elemCount = 0;
    while (i < n && raw[i] === '[' && elemCount < MAX_SD_ELEMENTS) {
      elemCount++;
      i++; // skip '['
      const idStart = i;
      while (i < n && raw[i] !== ' ' && raw[i] !== ']') i++;
      const sdId = raw.slice(idStart, i).toLowerCase();
      if (i >= n) {
        sdMalformed = true;
        break;
      }
      if (raw[i] === ']') {
        i++;
        continue;
      }

      const params = new Map<string, string>();
      let closedElem = false;
      let paramCount = 0;

      while (i < n) {
        while (i < n && raw[i] === ' ') i++;
        if (i >= n) break;
        if (raw[i] === ']') {
          i++;
          closedElem = true;
          break;
        }
        if (paramCount >= MAX_SD_PARAMS) {
          sdMalformed = true;
          break;
        }

        const keyStart = i;
        while (i < n && raw[i] !== '=' && raw[i] !== ' ' && raw[i] !== ']') i++;
        const key = raw.slice(keyStart, i);
        if (!key || i + 1 >= n || raw[i] !== '=' || raw[i + 1] !== '"') {
          sdMalformed = true;
          break;
        }
        i += 2; // skip '="'

        let val = '';
        let closedQuote = false;
        while (i < n) {
          const ch = raw[i]!;
          if (ch === '\\') {
            if (i + 1 < n) {
              val += raw[i + 1]!;
              i += 2;
              continue;
            }
            // 結尾單獨反斜線 → 截斷
            i = n;
            break;
          }
          if (ch === '"') {
            closedQuote = true;
            i++;
            break;
          }
          // SD 參數值內未跳脫的 ']' 視為格式損毀(與 mask.ts 一致)
          if (ch === ']') {
            break;
          }
          val += ch;
          i++;
        }

        if (!closedQuote) {
          sdMalformed = true;
          break;
        }
        paramCount++;
        params.set(key, val);
      }

      if (!closedElem) {
        sdMalformed = true;
      }

      if (sdId === 'synolog@6574') {
        // NQ19 / NQ21 縱深防禦:0x0014 一律丟棄 arg_5;SD 損毀且未確認 event_id 非 0x0014 時亦丟棄 arg_5(fail-closed)
        const eid = params.get('event_id')?.toLowerCase();
        if (eid === '0x0014' || (sdMalformed && !eid)) {
          params.delete('arg_5');
        }
        synolog = params;
      } else if (sdId === 'meta') {
        meta = params;
      }

      if (sdMalformed) break;
    }
  } else if (i < n) {
    sdMalformed = true;
  }

  // 5. MSG
  let msg: string;
  if (sdMalformed) {
    msg = safeFallbackMessage(raw);
  } else {
    if (i < n && raw[i] === ' ') i++;
    msg = cleanMsg(raw.slice(i));
  }

  return {
    severity: pri & 0x07,
    facility: pri >> 3,
    timestamp,
    hostname,
    appName,
    synolog,
    meta,
    msg,
    sdMalformed,
  };
}

/** System 修改使用者描述訊息萃取(PARSING §3.2;線性比對無正則回溯) */
function matchSystemUserDescChange(eventText: string): string | null {
  const prefix = 'The description of the user [';
  const middle = '] was changed to [';
  const suffix = '].';
  if (!eventText.startsWith(prefix) || !eventText.endsWith(suffix)) return null;
  const midIdx = eventText.indexOf(middle, prefix.length);
  if (midIdx <= prefix.length) return null;
  const target = eventText.slice(prefix.length, midIdx);
  if (!target || target.includes(']')) return null;
  return target.slice(0, MAX_FIELD_LEN);
}

/** 剝除 System MSG 開頭的 '<luser>:\t' 前綴 */
function stripSystemUserPrefix(msg: string): string {
  const tab = msg.indexOf(':\t');
  if (tab > 0 && tab < 128) return msg.slice(tab + 2);
  return msg;
}

const VALID_FILE_ACTIONS = new Set(['delete', 'rename', 'move', 'write', 'create', 'read']);

function resolveEventTime(timestamp: string, receivedMs: number): { eventTime: string; badTime: boolean } {
  const t = parseIsoTime(timestamp);
  const ok = t !== null && t - receivedMs <= NAS_MAX_FUTURE_MS && receivedMs - t <= NAS_MAX_PAST_MS;
  return {
    eventTime: taipeiText(ok ? t : receivedMs),
    badTime: !ok,
  };
}

/**
 * 解析單筆群暉 NAS Syslog(純函式):
 *   - 合法 RFC 5424 且為 WinFileService → kind: 'file'(並依 NQ4 計算 storeDetail 與 readStageRow)
 *   - 合法 RFC 5424 的 Connection / System / 其他 APP-NAME → kind: 'event'
 *   - 無法解析或畸形 → 不丟棄,進 kind: 'event'(category='other', action='other', parseError=true),message 已剝 BOM / SD 與遮罩
 */
export function parseNasSyslog(input: ParseNasInput): ParsedNasSyslog {
  const lists = input.lists ?? EMPTY_NAS_INGEST_LISTS;
  const receivedAt = new Date(input.receivedMs).toISOString();
  const parsed = parseRfc5424(input.raw);

  if (!parsed) {
    return {
      kind: 'event',
      badTime: true,
      parseError: true,
      row: {
        event_time: taipeiText(input.receivedMs),
        received_at: receivedAt,
        host: (input.host || '').slice(0, MAX_FIELD_LEN),
        app: '',
        severity: 6,
        category: 'other',
        action: 'other',
        protocol: '',
        event_id: '',
        seq_id: '0',
        account: '',
        account_type: '',
        is_admin: 0,
        src_ip: '::',
        target: '',
        result: '',
        message: safeFallbackMessage(input.raw),
        parse_ver: NAS_PARSE_VER,
      },
    };
  }

  const host = (input.host || parsed.hostname || '').slice(0, MAX_FIELD_LEN);
  const app = parsed.appName.slice(0, 64);
  const { eventTime, badTime } = resolveEventTime(parsed.timestamp, input.receivedMs);
  const sd = parsed.synolog;
  const seqId = seqno(parsed.meta?.get('sequenceId'));
  const synotype = sd?.get('synotype') ?? '';

  // WinFileService → nas_file_ops / nas_file_read_stage
  if (app === 'WinFileService' || synotype === 'WinFileService') {
    const rawEvent = (sd?.get('event') ?? '').trim().toLowerCase();
    // 若 SD 嚴重損毀且連 event / fname 都缺,改進 other 不丟棄
    if (parsed.sdMalformed && !rawEvent && !sd?.get('fname')) {
      return {
        kind: 'event',
        badTime,
        parseError: true,
        row: {
          event_time: eventTime,
          received_at: receivedAt,
          host,
          app,
          severity: parsed.severity,
          category: 'other',
          action: 'other',
          protocol: 'smb',
          event_id: '',
          seq_id: seqId,
          account: '',
          account_type: '',
          is_admin: 0,
          src_ip: '::',
          target: '',
          result: '',
          message: parsed.msg,
          parse_ver: NAS_PARSE_VER,
        },
      };
    }

    const action = VALID_FILE_ACTIONS.has(rawEvent) ? rawEvent : 'other';
    const { account, accountType } = normalizeNasAccount(sd?.get('luser'));
    const srcIp = ip(sd?.get('ip'));
    const isDir = (sd?.get('isdir') ?? '').trim().toLowerCase() === 'folder';
    const fileSizeBytes = parseNasFileSize(sd?.get('fsize'));
    const split = splitNasFname(sd?.get('fname'), action, isDir);
    // S2(需求方 2026-12-15 決定):rename / move 來源或目的任一方屬敏感共用資料夾皆算 sensitive = 1
    const srcSensitive = split.share !== '' && lists.sensitiveShares.has(split.share.toLowerCase());
    const dstSensitive = split.destShare !== '' && lists.sensitiveShares.has(split.destShare.toLowerCase());
    const sensitive = srcSensitive || dstSensitive ? 1 : 0;
    // NQ4 選項 A:Delete / Rename / Move / Write / Create / Other 存明細;Read 只存敏感共用資料夾明細,其餘只進 5 分鐘彙總
    const storeDetail = action !== 'read' || sensitive === 1;

    const row: NasFileOpRow = {
      event_time: eventTime,
      received_at: receivedAt,
      host,
      protocol: 'smb',
      action,
      account,
      account_type: accountType,
      src_ip: srcIp,
      share: split.share,
      path: split.path,
      path_to: split.pathTo,
      ext: split.ext,
      ext_to: split.extTo,
      is_dir: isDir ? 1 : 0,
      file_size_bytes: fileSizeBytes,
      seq_id: seqId,
      sensitive,
      parse_ver: NAS_PARSE_VER,
    };

    const readStageRow: NasFileReadStageRow | null = storeDetail
      ? null
      : {
          event_time: eventTime,
          host,
          account,
          src_ip: srcIp,
          share: split.share,
          path: split.path,
          ext: split.ext,
          is_dir: isDir ? 1 : 0,
        };

    return {
      kind: 'file',
      row,
      storeDetail,
      readStageRow,
      badTime,
      parseError: parsed.sdMalformed,
    };
  }

  // Connection → nas_events(PARSING §3.1)
  if (app === 'Connection' || synotype === 'Connection') {
    const eventId = (sd?.get('event_id') ?? '').trim().toLowerCase().slice(0, 32);
    const rawAccount = sd?.get('luser') || sd?.get('username') || sd?.get('arg_1') || '';
    const { account, accountType } = normalizeNasAccount(rawAccount);
    const isAdmin = account !== '' && lists.adminAccounts.has(account.toLowerCase()) ? 1 : 0;
    const srcIp = ip(sd?.get('arg_3'));
    const msg = parsed.msg || (sd?.get('event') ?? '').slice(0, MAX_NAS_MESSAGE_LEN);

    let action = 'other';
    let protocol = '';
    let result = '';
    let target = '';

    if (eventId === '0x0015') {
      action = 'login_fail';
      protocol = normalizeNasProtocol(sd?.get('arg_4')) || 'dsm';
      result = 'failure';
    } else if (eventId === '0x0014') {
      // NQ19: arg_5 已在 parseRfc5424 丟棄,這裡亦絕不存取 arg_5
      action = 'login_ok';
      protocol = normalizeNasProtocol(sd?.get('arg_4')) || 'dsm';
      result = 'success';
    } else if (eventId === '0x0004') {
      action = 'share_access';
      protocol = normalizeNasProtocol(sd?.get('arg_5')) || 'smb';
      result = 'success';
      target = (sd?.get('arg_7') ?? '').trim().slice(0, MAX_FIELD_LEN);
    } else {
      action = 'other';
      // 未知 event_id:僅接受白名單協定,不將未知 arg_5 原始值寫出
      protocol = normalizeNasProtocol(sd?.get('arg_4')) || normalizeNasProtocol(sd?.get('arg_5'));
    }

    return {
      kind: 'event',
      badTime,
      parseError: parsed.sdMalformed,
      row: {
        event_time: eventTime,
        received_at: receivedAt,
        host,
        app,
        severity: parsed.severity,
        category: 'auth',
        action,
        protocol,
        event_id: eventId,
        seq_id: seqId,
        account,
        account_type: accountType,
        is_admin: isAdmin,
        src_ip: srcIp,
        target,
        result,
        message: msg,
        parse_ver: NAS_PARSE_VER,
      },
    };
  }

  // System → nas_events(PARSING §3.2)
  if (app === 'System' || synotype === 'System') {
    const { account, accountType } = normalizeNasAccount(sd?.get('luser'));
    const isAdmin = account !== '' && lists.adminAccounts.has(account.toLowerCase()) ? 1 : 0;
    const eventText = sd?.get('event') ?? stripSystemUserPrefix(parsed.msg);
    const msg = parsed.msg || eventText.slice(0, MAX_NAS_MESSAGE_LEN);

    const descTarget = matchSystemUserDescChange(eventText);
    const isUserModify = descTarget !== null;

    return {
      kind: 'event',
      badTime,
      parseError: parsed.sdMalformed,
      row: {
        event_time: eventTime,
        received_at: receivedAt,
        host,
        app,
        severity: parsed.severity,
        category: isUserModify ? 'config' : 'system',
        action: isUserModify ? 'user_modify' : 'other',
        protocol: '',
        event_id: (sd?.get('event_id') ?? '').trim().toLowerCase().slice(0, 32),
        seq_id: seqId,
        account,
        account_type: accountType,
        is_admin: isAdmin,
        src_ip: '::',
        target: descTarget ?? '',
        result: isUserModify ? 'success' : '',
        message: msg,
        parse_ver: NAS_PARSE_VER,
      },
    };
  }

  // 其他未知 APP-NAME → other(不丟棄)
  const { account, accountType } = normalizeNasAccount(sd?.get('luser'));
  const isAdmin = account !== '' && lists.adminAccounts.has(account.toLowerCase()) ? 1 : 0;
  return {
    kind: 'event',
    badTime,
    parseError: parsed.sdMalformed,
    row: {
      event_time: eventTime,
      received_at: receivedAt,
      host,
      app,
      severity: parsed.severity,
      category: 'other',
      action: 'other',
      protocol: '',
      event_id: (sd?.get('event_id') ?? '').trim().toLowerCase().slice(0, 32),
      seq_id: seqId,
      account,
      account_type: accountType,
      is_admin: isAdmin,
      src_ip: '::',
      target: '',
      result: '',
      message: parsed.msg || (sd?.get('event') ?? '').slice(0, MAX_NAS_MESSAGE_LEN),
      parse_ver: NAS_PARSE_VER,
    },
  };
}
