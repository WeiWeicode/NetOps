/**
 * VPN 群組辨識與 PA 安全原則對應純函式(AO-3 / AO-4;docs/AD-OBJECT-VPN-PLAN.md §5.3、§6、§8):
 *   - 群組 → 可連目標以 PA 安全原則快照為準(不以 AD 說明欄決定),AD 說明欄只做參考並比對一致性
 *   - 規則 sourceUsers 的 "gsmctw\\vpn-gsmc-bpm" 去掉 NetBIOS 前綴、不分大小寫比對 AD 群組 sam
 *   - 群組種類:符合 VPN 基本權限規則(目的為 DC / DNS / Kerberos / LDAP / KMS / SmartIT 或名稱 VPNuse*)為 base,其餘為 access;
 *     若 ad_vpn_group.isManualKind = true 則保留網管手動設定
 */
import type { AdObjectRow, AdVpnGroupKind, AdVpnGroupRow } from '../../../infra/db/ad-directory.js';
import {
  expandAddresses,
  expandServices,
  indexObjects,
  intIp,
  type PolicyRule,
  type Snapshot as PolicySnapshot,
} from '../../pa-policy/core.js';
import { hasSuspectedPassword, isUnderOu, maskObjectDescription } from './mask.js';

export interface MatchedPaRuleInfo {
  name: string;
  disabled: boolean;
  destinations: string[];
  services: string[];
  applications: string[];
  schedule: string | null;
}

export interface ResolvedVpnGroup {
  groupGuid: string;
  domain: string;
  name: string;
  sam: string;
  dn: string;
  ouPath: string;
  description: string | null;
  descriptionMasked: boolean;
  kind: AdVpnGroupKind;
  isManualKind: boolean;
  paRules: MatchedPaRuleInfo[];
  paRuleNames: string[];
  targetSummary: string;
  descMatchesPolicy: boolean | null;
  note: string | null;
  updatedAt: string | null;
  updatedByEmp: string | null;
  updatedByName: string | null;
  version: string | null;
}

/** M5(§5.3):預設基本權限群組名稱與目的位址(DC DNS / Kerberos / LDAP / KMS 與 SmartIT) */
export const DEFAULT_VPN_BASE_GROUPS = ['VPNuse', 'VPNuse-Ameri', 'vpnuse-wholesun'] as const;
export const DEFAULT_VPN_BASE_DESTINATIONS = [
  '10.10.130.3',
  '10.10.130.4',
  '10.10.130.5',
  '10.10.130.190',
  'GSMCAD',
  'GSMC-DC1',
  'GSMC-DC2',
  'GSMC-DC3',
] as const;

/** M5:只包含 DC 基礎協定與 SmartIT,明確排除 ms-ds-smb 等檔案分享協定 */
const BASE_APP_HINTS = new Set([
  'dns',
  'dns-base',
  'kerberos',
  'ldap',
  'ldaps',
  'ms-kms',
  'active-directory',
  'active-directory-base',
]);

/** DNS(53)、Kerberos(88,464)、LDAP/GC(389,636,3268,3269)、KMS(1688)、SmartIT Agent(9001) */
const BASE_SERVICE_PORTS = new Set(['53', '88', '389', '464', '636', '1688', '3268', '3269', '9001']);

/**
 * P1(2026-12-14):DN 解析集中在此(原 vpn/core/usage-consistency.ts 私有函式搬來共用)。
 * PA 規則 sourceUsers 與 Group Mapping includeGroups 常用完整 DN(例 "cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw")。
 */

/** 依未跳脫的逗號切開 DN 的 RDN(支援 "\," 跳脫),每段去掉前後空白 */
function splitDnRdns(dn: string): string[] {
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

function rdnParts(rdn: string): { type: string; value: string } | null {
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

export interface ParsedPolicySourceUser {
  domain: string | null;
  netbios: string | null;
  sam: string;
  /** 來源為 DN 時的正規化 DN(normalizeDn) */
  dn?: string;
}

/**
 * 解析 PA 規則 sourceUsers / Group Mapping 項目:
 *   - "gsmctw\\vpn-gsmc-bpm" → { domain: 'gsmc.com.tw', netbios: 'gsmctw', sam: 'VPN-GSMC-BPM' }
 *   - "vpn-gsmc-bpm@gsmc.com.tw" → { domain: 'gsmc.com.tw', netbios: null, sam: 'VPN-GSMC-BPM' }
 *   - "cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw" → { domain: 'gsmc.com.tw', netbios: null, sam: 'VPN-GSMC-BPM', dn: 正規化 DN }
 *   - 純名稱 → { domain: null, netbios: null, sam: 名稱大寫 }
 */
export function parsePolicySourceUser(
  raw: string,
  netbiosMap: Readonly<Record<string, string>>,
): ParsedPolicySourceUser | null {
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'any' || s.toLowerCase() === 'known-user' || s.toLowerCase() === 'unknown') {
    return null;
  }
  if (looksLikeDn(s)) {
    const cn = extractCnFromDn(s);
    if (!cn) return null;
    return { domain: extractDomainFromDn(s), netbios: null, sam: cn.toUpperCase(), dn: normalizeDn(s) };
  }
  const slash = s.indexOf('\\');
  if (slash > 0) {
    const prefix = s.slice(0, slash).trim().toLowerCase();
    const sam = s.slice(slash + 1).trim().toUpperCase();
    if (!sam) return null;
    return { domain: netbiosMap[prefix] ?? null, netbios: prefix, sam };
  }
  const at = s.indexOf('@');
  if (at > 0) {
    const sam = s.slice(0, at).trim().toUpperCase();
    const dom = s.slice(at + 1).trim().toLowerCase();
    if (!sam) return null;
    return { domain: dom || null, netbios: null, sam };
  }
  return { domain: null, netbios: null, sam: s.toUpperCase() };
}

/** AD 群組索引(DN、(網域, sam)、(網域, 名稱)、sam),供 PA 規則 sourceUsers 對應 */
export interface AdGroupIndex {
  byDn: Map<string, AdObjectRow>;
  byDomainSam: Map<string, AdObjectRow>;
  byDomainName: Map<string, AdObjectRow>;
  bySam: Map<string, AdObjectRow[]>;
}

export function buildAdGroupIndex(groups: readonly AdObjectRow[]): AdGroupIndex {
  const idx: AdGroupIndex = { byDn: new Map(), byDomainSam: new Map(), byDomainName: new Map(), bySam: new Map() };
  for (const g of groups) {
    if (g.dn) idx.byDn.set(normalizeDn(g.dn), g);
    const dom = g.domain.toLowerCase();
    const sam = (g.sam ?? g.name ?? '').toUpperCase();
    const name = (g.name ?? '').toUpperCase();
    if (sam) {
      idx.byDomainSam.set(`${dom}|${sam}`, g);
      const list = idx.bySam.get(sam) ?? [];
      list.push(g);
      idx.bySam.set(sam, list);
    }
    if (name) idx.byDomainName.set(`${dom}|${name}`, g);
  }
  return idx;
}

/**
 * 一筆已解析的 sourceUsers 對應到哪些 AD 群組:
 *   DN 先對 ad_object.dn;對不到再以 (網域, sam 或名稱) 對;沒有網域且非 NetBIOS 前綴時以 sam 對所有網域
 */
export function matchParsedSourceUserGroups(parsed: ParsedPolicySourceUser, idx: AdGroupIndex): AdObjectRow[] {
  if (parsed.dn) {
    const hit = idx.byDn.get(parsed.dn);
    if (hit) return [hit];
  }
  if (parsed.domain) {
    const dom = parsed.domain.toLowerCase();
    const hit = idx.byDomainSam.get(`${dom}|${parsed.sam}`) ?? idx.byDomainName.get(`${dom}|${parsed.sam}`);
    return hit ? [hit] : [];
  }
  if (!parsed.netbios) return idx.bySam.get(parsed.sam) ?? [];
  return [];
}

/** 判斷一條 PA 規則是否為 VPN 規則(fromZones 含 sslvpn 或 tags 含 VPN) */
export function isVpnPolicyRule(rule: PolicyRule): boolean {
  if (rule.fromZones.some((z) => z.toLowerCase() === 'sslvpn')) return true;
  if (rule.tags.some((t) => t.toLowerCase() === 'vpn')) return true;
  return false;
}

/** 從說明欄提取 IPv4 或簡寫尾段(例 10.10.10.161、130.147、10.162),用於比對 PA 規則目的 */
export function extractDescIpHints(desc: string): string[] {
  const hints: string[] = [];
  const fullRe = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;
  const fullSet = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = fullRe.exec(desc)) !== null) {
    fullSet.add(m[1]!);
    hints.push(m[1]!);
  }
  // 常見簡寫(例 "(130.147)"、"10.162"):只在沒被完整 IPv4 覆蓋的片段找兩段數字
  const stripped = desc.replace(fullRe, ' ');
  const shortRe = /\b(\d{1,3}\.\d{1,3})\b/g;
  while ((m = shortRe.exec(stripped)) !== null) {
    const [a, b] = m[1]!.split('.').map(Number);
    if (a !== undefined && b !== undefined && a <= 255 && b <= 255) {
      hints.push(m[1]!);
    }
  }
  return [...new Set(hints)];
}

function normalizeDestToken(v: string): string {
  const s = v.trim().toLowerCase();
  return s.endsWith('/32') ? s.slice(0, -3) : s;
}

function isBaseServiceToken(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (s.includes('smartit')) return true;
  // 格式如 "tcp/53"、"udp/88"、"tcp/389,636" 或 "service-dns"
  const m = /^(?:tcp|udp)\/([\d,-]+)$/.exec(s);
  if (!m) return false;
  const parts = m[1]!.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => BASE_SERVICE_PORTS.has(p));
}

/**
 * M5(§5.3):依規則的目的與服務/應用判斷是否為「VPN 基本權限」規則
 *   - 目的不得為 any,且所有展開後的目的位址(或原始目的名稱)都必須在設定的基本權限目的清單(DC / SmartIT)內
 *   - 應用 / 服務不可含非基本協定(例 ms-ds-smb 檔案分享、rdp、web-browsing 等),且至少命中一項基本協定(DNS/Kerberos/LDAP/KMS/SmartIT)
 *   - 不再以規則名稱比對 "base"(避免 database / codebase 誤判)
 */
export function isBasePolicyRule(
  rule: PolicyRule,
  expandedDestinations: readonly string[],
  expandedServices: readonly string[],
  baseDestSet: ReadonlySet<string>,
): boolean {
  if (rule.destinations.length === 0 || expandedDestinations.length === 0) return false;
  if (expandedDestinations.some((d) => d.trim().toLowerCase() === 'any')) return false;

  const allDestInBase = expandedDestinations.every((d) => baseDestSet.has(normalizeDestToken(d)));
  const rawDestInBase = rule.destinations.every((d) => baseDestSet.has(normalizeDestToken(d)));
  if (!allDestInBase && !rawDestInBase) return false;

  const apps = rule.applications.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const nonAnyApps = apps.filter((a) => a !== 'any');
  const svcs = expandedServices.map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'application-default');
  const nonAnySvcs = svcs.filter((s) => s !== 'any');

  // 若明確指定應用程式:所有指定應用必須都屬於基本協定(出現 ms-ds-smb / rdp / ssl 等即非基本規則)
  if (nonAnyApps.length > 0) {
    if (!nonAnyApps.every((a) => BASE_APP_HINTS.has(a))) return false;
    // 若同時指定特定服務 port,也必須皆為基本 port(或為 application-default)
    if (nonAnySvcs.length > 0 && !nonAnySvcs.every(isBaseServiceToken)) return false;
    return true;
  }

  // 若 application 為 any:必須明確指定基本 port / SmartIT 服務(不可 service=any)
  if (nonAnySvcs.length > 0 && !svcs.includes('any')) {
    return nonAnySvcs.every(isBaseServiceToken);
  }
  return false;
}

function summarizeRuleTargets(rules: readonly MatchedPaRuleInfo[]): string {
  const active = rules.filter((r) => !r.disabled);
  const src = active.length ? active : rules;
  if (!src.length) return '';
  const dsts = new Set<string>();
  for (const r of src) {
    for (const d of r.destinations) dsts.add(d);
  }
  const list = [...dsts];
  if (list.length <= 4) return list.join(', ');
  return `${list.slice(0, 4).join(', ')} 等 ${list.length} 項`;
}

function compareDescWithPolicy(rawDesc: string | null, rules: readonly MatchedPaRuleInfo[]): boolean | null {
  if (!rawDesc || hasSuspectedPassword(rawDesc)) return null;
  const hints = extractDescIpHints(rawDesc);
  if (!hints.length) return null;
  const active = rules.filter((r) => !r.disabled);
  if (!active.length) return null;
  const allDstValues = active.flatMap((r) => r.destinations);
  if (!allDstValues.length || allDstValues.includes('any')) return null;

  return hints.every((hint) => {
    const isFull = hint.split('.').length === 4;
    return allDstValues.some((dst) => {
      const base = dst.split('/')[0]!;
      return isFull ? base === hint : base.endsWith(`.${hint}`);
    });
  });
}

export function resolveVpnGroups(input: {
  objects: readonly AdObjectRow[];
  savedVpnGroups: readonly AdVpnGroupRow[];
  policySnap: PolicySnapshot | null;
  vpnOu: string;
  netbiosMap: Readonly<Record<string, string>>;
  baseDestinations?: readonly string[];
  baseGroups?: readonly string[];
  /** P2:Windows 內建 / 預設群組名稱(說明不套密碼遮罩) */
  builtinGroups?: readonly string[];
}): ResolvedVpnGroup[] {
  const savedByGuid = new Map(input.savedVpnGroups.map((v) => [v.groupGuid.toLowerCase(), v]));
  const groups = input.objects.filter((o) => o.objectClass === 'group' && o.deletedAt === null);
  const baseDestSet = new Set(
    (input.baseDestinations ?? DEFAULT_VPN_BASE_DESTINATIONS).map(normalizeDestToken).filter(Boolean),
  );
  const baseGroupSet = new Set(
    (input.baseGroups ?? DEFAULT_VPN_BASE_GROUPS).map((g) => g.trim().toUpperCase()).filter(Boolean),
  );

  // 建立 DN / (domain, sam) / sam 索引(P1:DN 優先)
  const groupIdx = buildAdGroupIndex(groups);

  // 解析 PA VPN 規則並對應到 AD 群組 GUID
  const rulesByGroupGuid = new Map<string, { info: MatchedPaRuleInfo; isBase: boolean }[]>();
  if (input.policySnap) {
    const objIdx = indexObjects(input.policySnap.objects);
    const vpnRules = input.policySnap.rules.filter(isVpnPolicyRule);
    for (const r of vpnRules) {
      const dstSide = expandAddresses(r.destinations, objIdx);
      const destinations = dstSide.any
        ? ['any']
        : [
            ...new Set(
              dstSide.items.flatMap((it) => (it.values.length ? it.values : [it.name])),
            ),
          ];
      // 若僅有展開範圍但無明確文字,補 IP 範圍
      if (!destinations.length && dstSide.ranges.length) {
        for (const [a, b] of dstSide.ranges) {
          destinations.push(a === b ? intIp(a) : `${intIp(a)}-${intIp(b)}`);
        }
      }
      const services = expandServices(r.services, objIdx).flatMap((s) => (s.values.length ? s.values : [s.name]));
      const info: MatchedPaRuleInfo = {
        name: r.name,
        disabled: r.disabled,
        destinations,
        services: [...new Set(services)],
        applications: r.applications,
        schedule: r.schedule,
      };
      const baseFlag = isBasePolicyRule(r, destinations, info.services, baseDestSet);

      const matchedGuids = new Set<string>();
      for (const su of r.sourceUsers) {
        const parsed = parsePolicySourceUser(su, input.netbiosMap);
        if (!parsed) continue;
        for (const hit of matchParsedSourceUserGroups(parsed, groupIdx)) {
          matchedGuids.add(hit.objectGuid.toLowerCase());
        }
      }

      for (const guid of matchedGuids) {
        const arr = rulesByGroupGuid.get(guid) ?? [];
        arr.push({ info, isBase: baseFlag });
        rulesByGroupGuid.set(guid, arr);
      }
    }
  }

  // 篩出 VPN 群組:位於 VPN OU、或出現在 PA VPN 規則、或已在 ad_vpn_group 登記
  const out: ResolvedVpnGroup[] = [];
  for (const g of groups) {
    const guid = g.objectGuid.toLowerCase();
    const saved = savedByGuid.get(guid);
    const matched = rulesByGroupGuid.get(guid) ?? [];
    const inVpnOu = isUnderOu(g.ouPath, input.vpnOu);
    if (!inVpnOu && matched.length === 0 && !saved) continue;

    const sam = (g.sam ?? g.name ?? '').toUpperCase();
    const gName = (g.name ?? '').trim().toUpperCase();
    const isKnownBaseGroup = baseGroupSet.has(sam) || (gName !== '' && baseGroupSet.has(gName));
    // M5:群組判 base 的條件為已知基本群組,或其對應規則「全部」都是 base 規則(混合群組判 access)
    const activeMatched = matched.filter((m) => !m.info.disabled);
    const rulesForKind = activeMatched.length > 0 ? activeMatched : matched;
    const allRulesBase = rulesForKind.length > 0 && rulesForKind.every((m) => m.isBase);
    const autoKind: AdVpnGroupKind = isKnownBaseGroup || allRulesBase ? 'base' : 'access';
    const kind: AdVpnGroupKind = saved?.isManualKind ? saved.kind : autoKind;

    const paRules = matched.map((m) => m.info);
    const paRuleNames = input.policySnap ? paRules.map((r) => r.name) : (saved?.paRules ?? []);
    const masked = maskObjectDescription(g, input.builtinGroups ?? []);
    const descMatchesPolicy = input.policySnap
      ? compareDescWithPolicy(g.description, paRules)
      : (saved?.descMatchesPolicy ?? null);
    const targetSummary =
      summarizeRuleTargets(paRules) ||
      (paRuleNames.length ? `PA 規則：${paRuleNames.join(', ')}` : masked.masked ? '（說明已遮罩）' : (masked.text ?? ''));

    out.push({
      groupGuid: guid,
      domain: g.domain,
      name: g.name ?? g.sam ?? guid,
      sam,
      dn: g.dn,
      ouPath: g.ouPath,
      description: masked.text,
      descriptionMasked: masked.masked,
      kind,
      isManualKind: Boolean(saved?.isManualKind),
      paRules,
      paRuleNames,
      targetSummary,
      descMatchesPolicy,
      note: saved?.note ?? null,
      updatedAt: saved?.updatedAt ?? null,
      updatedByEmp: saved?.updatedByEmp ?? null,
      updatedByName: saved?.updatedByName ?? null,
      version: saved?.version ?? null,
    });
  }

  return out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'base' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hant');
  });
}
