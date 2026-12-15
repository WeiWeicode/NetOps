/**
 * TCP Syslog 分框器(RFC 6587;NS-5):
 *   - 同時支援 octet-counting(`<長度> <訊息>`)與換行分隔(`\n` / `\r\n`)
 *   - 處理跨封包分段、一包多筆(黏包)
 *   - 超長訊息(超過 maxMessageBytes,預設 8 KB):保留前 maxMessageBytes bytes、其餘直接略過並回傳 truncated=true,
 *     完成後自動對齊下一筆,緩衝區記憶體不會無限成長(docs/NAS-SYSLOG-PLAN.md §7.5)
 *   - 審查建議 1:octet-counting 長度前綴錯誤時回報 fatal=true,由 server 關閉連線讓傳送端重連對齊
 *     (避免純 octet 串流無換行時後續訊息全部被靜默吞掉)
 */

export interface SyslogFrame {
  raw: string;
  truncated: boolean;
}

export interface SyslogMalformedInfo {
  /** true 表示 octet 長度前綴損毀、無法保證在串流中重新對齊,呼叫端應關閉連線 */
  fatal: boolean;
}

export interface SyslogFramerOptions {
  maxMessageBytes: number;
  /** octet-counting 允許跳過的最大宣告長度(超過視為錯誤長度前綴,預設 1 MiB) */
  maxOctetFrameBytes?: number;
  onFrame: (frame: SyslogFrame) => void;
  onMalformed: (info: SyslogMalformedInfo) => void;
}

type Mode = 'detect' | 'octet-len' | 'octet-body' | 'line' | 'line-discard' | 'discard-line';

const DEFAULT_MAX_OCTET_FRAME_BYTES = 1024 * 1024;
const MAX_LEN_DIGITS = 7;

/** 將緩衝區安全轉成 UTF-8,若因位元組截斷造成尾端不完整的多位元組序列則修掉該殘片 */
function decodeUtf8Safe(buf: Buffer, truncated: boolean): string {
  if (!truncated || buf.length === 0) return buf.toString('utf8');
  let end = buf.length;
  let i = end - 1;
  while (i >= 0 && i >= end - 4 && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i >= 0) {
    const lead = buf[i]!;
    let expected = 1;
    if ((lead & 0xe0) === 0xc0) expected = 2;
    else if ((lead & 0xf0) === 0xe0) expected = 3;
    else if ((lead & 0xf8) === 0xf0) expected = 4;
    if (expected > 1 && end - i < expected) {
      end = i;
    }
  }
  return buf.subarray(0, end).toString('utf8');
}

export class SyslogFramer {
  private readonly maxMessageBytes: number;
  private readonly maxOctetFrameBytes: number;
  private readonly onFrame: (frame: SyslogFrame) => void;
  private readonly onMalformed: (info: SyslogMalformedInfo) => void;

  private mode: Mode = 'detect';
  private lenDigits = '';
  private octetRemaining = 0;
  private bodyChunks: Buffer[] = [];
  private bodyBytes = 0;
  private truncated = false;

  constructor(opts: SyslogFramerOptions) {
    this.maxMessageBytes = opts.maxMessageBytes;
    this.maxOctetFrameBytes = opts.maxOctetFrameBytes ?? DEFAULT_MAX_OCTET_FRAME_BYTES;
    this.onFrame = opts.onFrame;
    this.onMalformed = opts.onMalformed;
  }

  private reset(): void {
    this.mode = 'detect';
    this.lenDigits = '';
    this.octetRemaining = 0;
    this.bodyChunks = [];
    this.bodyBytes = 0;
    this.truncated = false;
  }

  private appendBody(slice: Buffer): void {
    if (slice.length === 0) return;
    const room = this.maxMessageBytes - this.bodyBytes;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    if (slice.length <= room) {
      this.bodyChunks.push(Buffer.from(slice));
      this.bodyBytes += slice.length;
    } else {
      this.bodyChunks.push(Buffer.from(slice.subarray(0, room)));
      this.bodyBytes += room;
      this.truncated = true;
    }
  }

  private emitBody(stripTrailingCr: boolean): void {
    let buf = this.bodyChunks.length === 1 ? this.bodyChunks[0]! : Buffer.concat(this.bodyChunks, this.bodyBytes);
    if (stripTrailingCr && !this.truncated && buf.length > 0 && buf[buf.length - 1] === 0x0d) {
      buf = buf.subarray(0, buf.length - 1);
    }
    const wasTruncated = this.truncated;
    this.reset();
    if (buf.length === 0) return;
    const raw = decodeUtf8Safe(buf, wasTruncated);
    if (raw.length > 0) {
      this.onFrame({ raw, truncated: wasTruncated });
    }
  }

  push(chunk: Buffer): void {
    let offset = 0;
    const len = chunk.length;

    while (offset < len) {
      if (this.mode === 'detect') {
        const b = chunk[offset]!;
        if (b === 0x0a || b === 0x0d) {
          offset++;
          continue;
        }
        if (b >= 0x30 && b <= 0x39) {
          // B2 取捨說明: RFC 5424 / 3164 Syslog(含 DSM)一律以 '<PRI>' 開頭,
          // 因此在 detect 狀態遇到數字開頭視為 octet-counting 長度前綴;若後續格式不符則回報 fatal=true 由呼叫端斷線重對齊
          this.mode = 'octet-len';
          this.lenDigits = String.fromCharCode(b);
          offset++;
        } else {
          this.mode = 'line';
        }
        continue;
      }

      if (this.mode === 'octet-len') {
        const b = chunk[offset]!;
        offset++;
        if (b >= 0x30 && b <= 0x39) {
          this.lenDigits += String.fromCharCode(b);
          if (this.lenDigits.length > MAX_LEN_DIGITS) {
            this.reset();
            this.mode = 'discard-line';
            this.onMalformed({ fatal: true });
          }
          continue;
        }
        if (b === 0x20) {
          const declared = Number(this.lenDigits);
          if (
            this.lenDigits.startsWith('0') ||
            !Number.isSafeInteger(declared) ||
            declared <= 0 ||
            declared > this.maxOctetFrameBytes
          ) {
            this.reset();
            this.mode = 'discard-line';
            this.onMalformed({ fatal: true });
            continue;
          }
          this.octetRemaining = declared;
          this.lenDigits = '';
          this.mode = 'octet-body';
          continue;
        }
        // 非數字也非空白:錯誤長度前綴(fatal=true,建議 server 直接斷線重對齊)
        this.reset();
        if (b !== 0x0a) this.mode = 'discard-line';
        this.onMalformed({ fatal: true });
        continue;
      }

      if (this.mode === 'octet-body') {
        const take = Math.min(this.octetRemaining, len - offset);
        const slice = chunk.subarray(offset, offset + take);
        this.appendBody(slice);
        offset += take;
        this.octetRemaining -= take;
        if (this.octetRemaining === 0) {
          this.emitBody(false);
        }
        continue;
      }

      if (this.mode === 'line') {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx !== -1) {
          this.appendBody(chunk.subarray(offset, nlIdx));
          offset = nlIdx + 1;
          this.emitBody(true);
        } else {
          this.appendBody(chunk.subarray(offset));
          offset = len;
          if (this.truncated) {
            this.mode = 'line-discard';
          }
        }
        continue;
      }

      if (this.mode === 'line-discard') {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx !== -1) {
          offset = nlIdx + 1;
          this.emitBody(false);
        } else {
          offset = len;
        }
        continue;
      }

      if (this.mode === 'discard-line') {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx !== -1) {
          offset = nlIdx + 1;
          this.reset();
        } else {
          offset = len;
        }
      }
    }
  }

  /** 連線結束(EOF)時呼叫,處理最後一筆無結尾換行的訊息 */
  flush(): void {
    if (this.mode === 'line' || this.mode === 'line-discard') {
      if (this.bodyBytes > 0) this.emitBody(true);
      else this.reset();
    } else if (this.mode === 'octet-len' || this.mode === 'octet-body') {
      this.reset();
      this.onMalformed({ fatal: false });
    } else {
      this.reset();
    }
  }
}
