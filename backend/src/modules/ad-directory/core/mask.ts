/**
 * AD 物件遮罩與比對純函式(AO-3 / AO-4;docs/AD-OBJECT-VPN-PLAN.md §7、§11 Q6/Q17):
 *   - Q17: 說明欄若疑似含密碼(密碼 / pwd / password / passwd / pw: / pass: 等關鍵字),在清單、明細、異動與 CSV 一律遮罩
 *   - 離職 OU 判斷與高權限 VPN 群組萬用字元比對(純迴圈,不組使用者正規表示式避免 ReDoS)
 */
import type { AdAttributeDiff } from '../../../infra/db/ad-directory.js';

export const MASKED_DESCRIPTION_TEXT = '【說明疑似含密碼，已遮罩，請至 ADUC 清除】';

/**
 * Q17(M1):比對說明欄是否疑似含密碼
 *   - 先做 NFKC 正規化(還原全形英數與冒號如「ＰＷ：」)再轉小寫
 *   - password / passwd / pwd 後面不要求字界(覆蓋 Password1234、pwd123、passwd2024)
 *   - pw / pass 要求前有字界且後面接空白 / : / = / ：(覆蓋 PW 1234、pass 1234、ＰＷ:1234;刻意不誤判 passport、bypass)
 *   - 中文「密碼」「密码」維持原樣
 */
const SUSPECTED_PASSWORD_RE = /密碼|密码|(?:password|passwd|pwd)|\b(?:pw|pass)[\s:=：]/;

export function hasSuspectedPassword(text: string | null | undefined): boolean {
  if (!text) return false;
  const norm = text.normalize('NFKC').toLowerCase();
  return SUSPECTED_PASSWORD_RE.test(norm);
}

export function maskDescription(text: string | null | undefined): { text: string | null; masked: boolean } {
  if (text === null || text === undefined) return { text: null, masked: false };
  if (hasSuspectedPassword(text)) {
    return { text: MASKED_DESCRIPTION_TEXT, masked: true };
  }
  return { text, masked: false };
}

/**
 * P2(2026-12-14 驗收):Windows 內建 / 預設群組(位於 CN=Builtin、CN=Users 容器)的說明是微軟預設文字,
 * 常含 "Password"(例 Allowed / Denied RODC Password Replication Group、Cryptographic Operators),不套密碼遮罩。
 * 清單由設定 NETOPS_AD_BUILTIN_GROUPS 覆寫(config.ad.dirBuiltinGroups);預設如下。
 */
export const DEFAULT_WINDOWS_BUILTIN_GROUPS = [
  // CN=Builtin
  'Access Control Assistance Operators',
  'Account Operators',
  'Administrators',
  'Backup Operators',
  'Certificate Service DCOM Access',
  'Cryptographic Operators',
  'Distributed COM Users',
  'Event Log Readers',
  'Guests',
  'Hyper-V Administrators',
  'IIS_IUSRS',
  'Incoming Forest Trust Builders',
  'Network Configuration Operators',
  'Performance Log Users',
  'Performance Monitor Users',
  'Pre-Windows 2000 Compatible Access',
  'Print Operators',
  'RDS Endpoint Servers',
  'RDS Management Servers',
  'RDS Remote Access Servers',
  'Remote Desktop Users',
  'Remote Management Users',
  'Replicator',
  'Server Operators',
  'Storage Replica Administrators',
  'Terminal Server License Servers',
  'Users',
  'Windows Authorization Access Group',
  // CN=Users
  'Allowed RODC Password Replication Group',
  'Cert Publishers',
  'Cloneable Domain Controllers',
  'Denied RODC Password Replication Group',
  'DnsAdmins',
  'DnsUpdateProxy',
  'Domain Admins',
  'Domain Computers',
  'Domain Controllers',
  'Domain Guests',
  'Domain Users',
  'Enterprise Admins',
  'Enterprise Key Admins',
  'Enterprise Read-only Domain Controllers',
  'Group Policy Creator Owners',
  'Key Admins',
  'Protected Users',
  'RAS and IAS Servers',
  'Read-only Domain Controllers',
  'Schema Admins',
] as const;

export interface DescribedAdObject {
  objectClass: string;
  dn: string | null;
  name: string | null;
  sam: string | null;
  description: string | null;
}

/** 物件是否為 Windows 內建 / 預設群組:群組、DN 直接位於 CN=Builtin 或 CN=Users 容器之下,且名稱或 sam 在清單內(不分大小寫) */
export function isWindowsBuiltinGroup(o: Omit<DescribedAdObject, 'description'>, builtinGroupNames: readonly string[]): boolean {
  if (o.objectClass !== 'group' || !o.dn || builtinGroupNames.length === 0) return false;
  const rdns = o.dn.split(',').map((r) => r.replace(/\s*=\s*/, '=').trim().toLowerCase());
  if (rdns.length < 3) return false;
  if (rdns[1] !== 'cn=builtin' && rdns[1] !== 'cn=users') return false;
  if (!rdns.slice(2).every((r) => r.startsWith('dc='))) return false;
  const names = new Set(builtinGroupNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const name = (o.name ?? '').trim().toLowerCase();
  const sam = (o.sam ?? '').trim().toLowerCase();
  return (name !== '' && names.has(name)) || (sam !== '' && names.has(sam));
}

/** 物件說明是否疑似含密碼(Windows 內建群組例外) */
export function objectHasSuspectedPassword(o: DescribedAdObject, builtinGroupNames: readonly string[]): boolean {
  if (isWindowsBuiltinGroup(o, builtinGroupNames)) return false;
  return hasSuspectedPassword(o.description);
}

/** 依物件遮罩說明(Windows 內建群組例外,其他物件同 maskDescription) */
export function maskObjectDescription(o: DescribedAdObject, builtinGroupNames: readonly string[]): { text: string | null; masked: boolean } {
  if (isWindowsBuiltinGroup(o, builtinGroupNames)) return { text: o.description ?? null, masked: false };
  return maskDescription(o.description);
}

/** 異動紀錄遮罩:物件為 Windows 內建群組時保留原文,其他同 maskAttributeDiff */
export function maskObjectAttributeDiff(
  diff: AdAttributeDiff | null,
  o: Omit<DescribedAdObject, 'description'> | null | undefined,
  builtinGroupNames: readonly string[],
): AdAttributeDiff | null {
  if (o && isWindowsBuiltinGroup(o, builtinGroupNames)) return diff;
  return maskAttributeDiff(diff);
}

/** 遮罩異動紀錄中疑似含密碼的 description 前後值 */
export function maskAttributeDiff(diff: AdAttributeDiff | null): AdAttributeDiff | null {
  if (!diff) return null;
  let changed = false;
  const out: AdAttributeDiff = {};
  for (const [k, v] of Object.entries(diff)) {
    if (k === 'description' && v && typeof v === 'object') {
      const oldMasked = typeof v.old === 'string' && hasSuspectedPassword(v.old) ? MASKED_DESCRIPTION_TEXT : v.old;
      const newMasked = typeof v.new === 'string' && hasSuspectedPassword(v.new) ? MASKED_DESCRIPTION_TEXT : v.new;
      if (oldMasked !== v.old || newMasked !== v.new) changed = true;
      out[k] = { old: oldMasked, new: newMasked };
    } else {
      out[k] = v;
    }
  }
  return changed ? out : diff;
}

/** 判斷 OU 路徑是否包含任一離職 OU(S7:逐層比對 OU 名稱完全相等,不分大小寫,不用子字串) */
export function isResignedOu(ouPath: string, resignedKeywords: readonly string[]): boolean {
  if (!ouPath || resignedKeywords.length === 0) return false;
  const segs = ouPath
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const kws = new Set(resignedKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean));
  return segs.some((seg) => kws.has(seg));
}

/** 判斷 OU 路徑是否位於指定根 OU(完全相等或為其子 OU,不分大小寫) */
export function isUnderOu(ouPath: string, targetOu: string): boolean {
  const target = targetOu.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!target) return true;
  const cur = ouPath.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return cur === target || cur.startsWith(`${target}/`);
}

/** 簡易 * 萬用字元比對(不分大小寫,線性雙指標避免 ReDoS) */
export function matchesGlob(value: string, pattern: string): boolean {
  const s = value.toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/** 判斷群組名稱是否命中任一高權限 VPN 群組樣式(Q6, V3-⑤) */
export function isHighPrivVpnGroup(nameOrSam: string, patterns: readonly string[]): boolean {
  if (!nameOrSam) return false;
  return patterns.some((pat) => matchesGlob(nameOrSam, pat));
}

/** 判斷帳號是否已到期(UTC 時間早於等於 nowMs) */
export function isAccountExpired(accountExpiresAt: string | null, nowMs: number): boolean {
  if (!accountExpiresAt) return false;
  const ms = Date.parse(accountExpiresAt);
  return Number.isFinite(ms) && ms <= nowMs;
}
