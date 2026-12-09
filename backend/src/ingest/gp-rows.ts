/**
 * GlobalProtect(VP-1;docs/VPN-REPORT-PLAN.md §4、PA-FORWARDING-SPEC B.5)→ netops.pa_globalprotect 一列(deploy/clickhouse/migrations/007)。
 * 純函式,不依賴 Redis / ClickHouse。即時轉送(Stream 的 JSON)與 FTP 補漏(CSV 經 palog.readLog,鍵名相同)共用,
 * 兩個來源的欄位與去重鍵才會一致(VP-0 報告 §2.2:兩邊的 time 都到秒、帳號字串相同)。
 *
 * 去重鍵(需求方 2026-12-09):time + user + machine + eventId + stage + status + publicIp;user 先正規化(normalizeGpUser)。
 */
import { gpKey } from '../infra/clickhouse/index.js';
import { ip, parsePaTime, taipeiText, type Row, type RowIssues } from './rows.js';

export { gpKey, type GpKeyParts } from '../infra/clickhouse/index.js';

/** 文字欄位上限(PA 欄位本身不長;description、error 放寬) */
const MAX_FIELD = 256;
const MAX_TEXT = 1024;
const U32 = 4_294_967_295;

/** 事件時間和收到時間最多差多少(同 rows.ts MAX_SKEW_MS 的理由;GlobalProtect 量小,用同一個值) */
export const GP_MAX_SKEW_MS = 7 * 86_400_000;

/** 控制字元(含 C1)換成空白:欄位來自網際網路上未驗證的用戶端(撞密碼來源),下游畫面與匯出少一層風險(資安審查 M3) */
const text = (v: unknown, max = MAX_FIELD): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').slice(0, max).replace(/\p{Cc}/gu, ' ');

function uint32(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= U32 ? n : 0;
}

/**
 * 帳號正規化(企劃 §3 第 6 點;VP-0 §2.5 加上 UPN):去掉網域前綴(最後一個 \ 之前)與 UPN 網域(第一個 @ 之後)、去所有空白、轉大寫。
 *   corp\S000001、CORP\S000001、S000001@corp.example.com → S000001;沒有帳號 → ''
 */
export function normalizeGpUser(v: unknown): string {
  let s = text(v);
  const bs = s.lastIndexOf('\\');
  if (bs >= 0) s = s.slice(bs + 1);
  const at = s.indexOf('@');
  if (at >= 0) s = s.slice(0, at);
  return s.replace(/\s+/g, '').toUpperCase();
}

/**
 * 一筆紀錄(Stream JSON 或 FTP CSV 的鍵)→ 一列。
 * receivedMs:即時 = Stream ID 的毫秒;FTP 補漏傳 null(沒有收到時間:時間不合法回 null,呼叫端計數略過;received_at = event_time)。
 * 即時轉送的時間不合法或偏差過大時改用收到時間(issues.badTime,同 rows.ts),這種列和 FTP 的同一筆去重鍵會不同(極少數)。
 */
export function toGpRecordRow(rec: Record<string, unknown>, receivedMs: number | null, source: 'http' | 'ftp', issues: RowIssues): Row | null {
  const t = parsePaTime(rec.time);
  let eventTime: string;
  let received: string;
  if (receivedMs === null) {
    if (!t) return null;
    eventTime = t.text;
    received = new Date(t.ms).toISOString();
  } else {
    const ok = t !== null && Math.abs(t.ms - receivedMs) <= GP_MAX_SKEW_MS;
    if (!ok) issues.badTime = true;
    eventTime = ok ? t.text : taipeiText(receivedMs);
    received = new Date(receivedMs).toISOString();
  }
  return {
    event_time: eventTime,
    received_at: received,
    user: normalizeGpUser(rec.user),
    user_raw: text(rec.user),
    machine: text(rec.machine),
    event_id: text(rec.eventId, 64),
    stage: text(rec.stage, 64),
    status: text(rec.status, 32),
    public_ip: ip(rec.publicIp),
    private_ip: ip(rec.privateIp),
    auth: text(rec.auth, 64),
    region: text(rec.region, 64),
    client_ver: text(rec.clientVer, 64),
    os: text(rec.os, 64),
    portal: text(rec.portal, 64),
    error: text(rec.error, MAX_TEXT),
    description: text(rec.description, MAX_TEXT),
    repeat_count: uint32(rec.repeat),
    source,
  };
}

/** Stream 一筆的 d 欄位 → 一列;不是 JSON 物件回 null(呼叫端計為 malformed 並 ACK) */
export function toGpRow(data: string, receivedMs: number, issues: RowIssues): Row | null {
  let rec: unknown;
  try {
    rec = JSON.parse(data);
  } catch {
    return null;
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  return toGpRecordRow(rec as Record<string, unknown>, receivedMs, 'http', issues);
}

/** 一列(toGpRecordRow 的結果)→ 去重鍵;event_time 是台灣當地時間字串 */
export function gpRowKey(row: Row): string {
  const t = parsePaTime(String(row.event_time));
  return gpKey({
    sec: t ? Math.floor(t.ms / 1000) : 0,
    user: String(row.user),
    machine: String(row.machine),
    eventId: String(row.event_id),
    stage: String(row.stage),
    status: String(row.status),
    publicIp: String(row.public_ip),
  });
}
