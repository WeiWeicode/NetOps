/**
 * AD DN 解析共用純函式(P1 2026-12-14:原 vpn/core/usage-consistency.ts 私有函式搬來共用;vpn-groups.ts 再匯出,mask.ts 直接用)。
 * PA 規則 sourceUsers 與 Group Mapping includeGroups 常用完整 DN(例 "cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw")。
 */

/** 依未跳脫的逗號切開 DN 的 RDN(支援 "\," 跳脫),每段去掉前後空白 */
export function splitDnRdns(dn: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < dn.length; i += 1) {
    const ch = dn[i]!;
    if (ch === '\\' && i + 1 < dn.length) {
      cur += ch + dn[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === ',') {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

export function rdnParts(rdn: string): { type: string; value: string } | null {
  const eq = rdn.indexOf('=');
  if (eq <= 0) return null;
  return { type: rdn.slice(0, eq).trim().toLowerCase(), value: rdn.slice(eq + 1).trim() };
}

/** 判斷字串是否像 DN:第一段是 cn=,且至少還有一段 ou= / dc= / cn=(沒有 dc= 時網域為 null,改以 DN 或 sam 比對) */
export function looksLikeDn(raw: string): boolean {
  const rdns = splitDnRdns(raw).map(rdnParts);
  if (rdns.length < 2 || rdns[0]?.type !== 'cn') return false;
  return rdns.slice(1).every((r) => r !== null && ['ou', 'dc', 'cn', 'o', 'l'].includes(r.type));
}

/** DN 正規化:不分大小寫、逗號與等號兩側去空白(例 "CN=VPN-ERP, OU=VPN Group,DC=gsmc" → "cn=vpn-erp,ou=vpn group,dc=gsmc") */
export function normalizeDn(dn: string): string {
  return splitDnRdns(dn)
    .map((rdn) => {
      const p = rdnParts(rdn);
      return (p ? `${p.type}=${p.value}` : rdn).toLowerCase();
    })
    .join(',');
}

/** 從 DN 字串抽取網域(例 "cn=vpn-erp,ou=vpn,dc=gsmc,dc=com,dc=tw" → "gsmc.com.tw") */
export function extractDomainFromDn(dn: string): string | null {
  const parts = splitDnRdns(dn)
    .map(rdnParts)
    .filter((p): p is { type: string; value: string } => p !== null && p.type === 'dc')
    .map((p) => p.value.toLowerCase())
    .filter(Boolean);
  return parts.length ? parts.join('.') : null;
}

/** 從 DN 字串抽取第一個 CN 名稱(例 "cn=vpn-erp,ou=vpn,dc=gsmc,dc=com,dc=tw" → "vpn-erp";"\," 還原為 ",") */
export function extractCnFromDn(dn: string): string | null {
  for (const rdn of splitDnRdns(dn)) {
    const p = rdnParts(rdn);
    if (p?.type === 'cn' && p.value) return p.value.replace(/\\(.)/g, '$1');
  }
  return null;
}
