/**
 * 接收端 DSM 登入權杖遮罩純函式(NS-5b;NQ19、docs/NAS-SYSLOG-PARSING.md §2):
 *   - 僅針對 RFC 5424 STRUCTURED-DATA 中 [synolog@6574 ...] 且同一段含 event_id="0x0014"(DSM 登入成功)的 arg_5 值,
 *     將其值替換為固定字串 "<redacted>"。
 *   - 訊息其餘所有位元組(含 arg_5= 鍵本身、其他參數、[meta ...]、BOM 與 MSG)原樣保留。
 *   - 其他 event_id(如 0x0004 的 arg_5="CIFS"、0x0015)、System、WinFileService、無 arg_5 或 BSD(RFC 3164)皆原樣不動。
 *   - fail-closed:arg_5 值未正常結尾(截斷或格式損毀)時,除非同一段已先讀到 event_id 且不是 "0x0014",
 *     一律自 arg_5=" 起至訊息結尾整段換成 "<redacted>"(不依賴 event_id 與 arg_5 的先後順序;寧可多遮)。
 *   - 嚴格 O(n) 線性掃描,不使用回溯型正則,無 ReDoS 風險。
 */

const SYNOLOG_SD_ID = 'synolog@6574';
const TARGET_EVENT_ID = '0x0014';
export const NAS_TOKEN_REDACTED = '<redacted>';

/** 定位 RFC 5424 STRUCTURED-DATA 起始 '[' 索引;非 RFC 5424 或 SD 為 '-' 時回傳 -1 */
function findRfc5424SdStart(raw: string): number {
  const n = raw.length;
  if (n < 15 || raw[0] !== '<') return -1;

  // <PRI> (1-3 位數字)
  let i = 1;
  let digits = 0;
  while (i < n && raw[i]! >= '0' && raw[i]! <= '9' && digits < 3) {
    i++;
    digits++;
  }
  if (digits === 0 || i >= n || raw[i] !== '>') return -1;
  i++;

  // VERSION (1-2 位數字, >= 1) + SP
  const verStart = i;
  let verDigits = 0;
  while (i < n && raw[i]! >= '0' && raw[i]! <= '9' && verDigits < 2) {
    i++;
    verDigits++;
  }
  if (verDigits === 0 || i >= n || raw[i] !== ' ') return -1;
  if (Number(raw.slice(verStart, i)) < 1) return -1;
  i++;

  // 依序略過 TIMESTAMP、HOSTNAME、APP-NAME、PROCID、MSGID 五個空白分隔欄位
  for (let field = 0; field < 5; field++) {
    const start = i;
    while (i < n && raw[i] !== ' ') i++;
    if (i === start || i >= n) return -1;
    i++;
  }

  return i < n && raw[i] === '[' ? i : -1;
}

interface MaskEdit {
  start: number;
  end: number;
}

function applyEdits(raw: string, edits: MaskEdit[]): string {
  if (edits.length === 0) return raw;
  let out = '';
  let cursor = 0;
  for (const e of edits) {
    out += raw.slice(cursor, e.start) + NAS_TOKEN_REDACTED;
    cursor = e.end;
  }
  out += raw.slice(cursor);
  return out;
}

/**
 * 遮罩 DSM 登入成功(event_id="0x0014")訊息中的 arg_5 權杖;不命中時原樣回傳原字串。
 */
export function maskNasRaw(raw: string): string {
  const sdStart = findRfc5424SdStart(raw);
  if (sdStart === -1) return raw;

  const n = raw.length;
  const edits: MaskEdit[] = [];
  let i = sdStart;

  while (i < n && raw[i] === '[') {
    i++; // 跳過 '['
    const idStart = i;
    while (i < n && raw[i] !== ' ' && raw[i] !== ']') i++;
    const sdId = raw.slice(idStart, i).toLowerCase();

    if (i >= n) break;
    if (raw[i] === ']') {
      i++;
      continue;
    }

    if (sdId !== SYNOLOG_SD_ID) {
      // 非 synolog@6574 的 SD-ELEMENT:線性跳過(正確處理引號內跳脫)
      let inQuotes = false;
      while (i < n) {
        const ch = raw[i]!;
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
      continue;
    }

    // 掃描 [synolog@6574 ...] 內部參數
    let isTargetEvent = false;
    /** 同一段內是否已讀到完整的 event_id(用於 fail-closed 判斷:只有確定不是 0x0014 才放行) */
    let eventIdSeen = false;
    const localArg5: MaskEdit[] = [];
    let failClosedFrom = -1;
    let malformedAt = -1;

    while (i < n) {
      while (i < n && raw[i] === ' ') i++;
      if (i >= n) break;
      if (raw[i] === ']') {
        i++;
        break;
      }

      const keyStart = i;
      while (i < n && raw[i] !== '=' && raw[i] !== ' ' && raw[i] !== ']') i++;
      const key = raw.slice(keyStart, i);

      if (i + 1 >= n || raw[i] !== '=' || raw[i + 1] !== '"') {
        malformedAt = keyStart;
        break;
      }
      i += 2; // 跳過 ="

      const valStart = i;
      let closed = false;
      let eventIdVal = '';

      while (i < n) {
        const ch = raw[i]!;
        if (ch === '\\') {
          if (i + 1 < n) {
            if (key === 'event_id' && eventIdVal.length < 16) {
              eventIdVal += raw[i + 1]!;
            }
            i += 2;
            continue;
          }
          // 結尾為單獨反斜線 → 截斷,未正常閉合
          i = n;
          break;
        }
        if (ch === '"') {
          closed = true;
          const valEnd = i;
          i++;
          if (key === 'event_id') {
            eventIdSeen = true;
            if (eventIdVal.toLowerCase() === TARGET_EVENT_ID) {
              isTargetEvent = true;
            }
          } else if (key === 'arg_5') {
            localArg5.push({ start: valStart, end: valEnd });
          }
          break;
        }
        // RFC 5424 SD 值內未跳脫的 ']' 代表 arg_5 缺少結尾引號或格式損毀 → fail-closed
        if (ch === ']' && key === 'arg_5') {
          break;
        }
        if (key === 'event_id' && eventIdVal.length < 16) {
          eventIdVal += ch;
        }
        i++;
      }

      if (!closed) {
        if (key === 'arg_5') {
          failClosedFrom = valStart;
        }
        break;
      }
    }

    // 處理單一 [synolog@6574 ...] 結果
    // M1(!331 審查):arg_5 未正常結尾時,尚未讀到 event_id(可能排在 arg_5 之後或已被截斷)也視為命中
    if (failClosedFrom >= 0 && (isTargetEvent || !eventIdSeen)) {
      for (const e of localArg5) edits.push(e);
      edits.push({ start: failClosedFrom, end: n });
      return applyEdits(raw, edits);
    }

    if (malformedAt >= 0) {
      // 格式損毀時的 fail-closed 檢查:若同一元素已確認(或後續含) event_id="0x0014",尋找 arg_5=" 並遮至結尾
      const hitTarget = isTargetEvent || raw.indexOf('event_id="0x0014"', malformedAt) !== -1;
      if (hitTarget) {
        for (const e of localArg5) edits.push(e);
        const arg5Idx = raw.indexOf('arg_5="', malformedAt);
        if (arg5Idx !== -1) {
          edits.push({ start: arg5Idx + 7, end: n });
          return applyEdits(raw, edits);
        }
      }
      break;
    }

    if (isTargetEvent) {
      for (const e of localArg5) edits.push(e);
    }
  }

  return applyEdits(raw, edits);
}
