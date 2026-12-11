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
import { hasSuspectedPassword, isUnderOu, maskDescription } from './mask.js';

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

const BASE_GROUP_NAME_RE = /^vpnuse(?:[-_].*)?$/i;
const BASE_RULE_NAME_RE = /(?:default\s+to|vpnuse|gsmcad|base|dns|kerberos|ldap)/i;
const BASE_APP_HINTS = new Set(['dns', 'kerberos', 'ldap', 'ms-ds-smb', 'ms-kms', 'active-directory', 'active-directory-base']);

/** 解析 PA 規則 sourceUsers 項目(例 "gsmctw\\vpn-gsmc-bpm" → { domain: 'gsmc.com.tw', sam: 'VPN-GSMC-BPM' }) */
export function parsePolicySourceUser(
  raw: string,
  netbiosMap: Readonly<Record<string, string>>,
): { domain: string | null; netbios: string | null; sam: string } | null {
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'any' || s.toLowerCase() === 'known-user' || s.toLowerCase() === 'unknown') {
    return null;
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

/** 判斷一條 PA 規則是否為 VPN 規則(fromZones 含 sslvpn 或 tags 含 VPN) */
export function isVpnPolicyRule(rule: PolicyRule): boolean {
  if (rule.fromZones.some((z) => z.toLowerCase() === 'sslvpn')) return true;
  if (rule.tags.some((t) => t.toLowerCase() === 'vpn')) return true;
  return false;
}

/** 從說明欄提取 IPv4 或簡寫尾段(例 10.10.10.161、130.147、10.162),用於比對 PA 規則目的 */
function extractDescIpHints(desc: string): string[] {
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

/** 判斷一條 PA 規則是否為基本權限規則(DC / DNS / Kerberos / LDAP / KMS 等) */
function isBasePolicyRule(rule: PolicyRule): boolean {
  if (BASE_RULE_NAME_RE.test(rule.name)) return true;
  if (rule.applications.some((a) => BASE_APP_HINTS.has(a.toLowerCase()))) return true;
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
}): ResolvedVpnGroup[] {
  const savedByGuid = new Map(input.savedVpnGroups.map((v) => [v.groupGuid.toLowerCase(), v]));
  const groups = input.objects.filter((o) => o.objectClass === 'group' && o.deletedAt === null);

  // 建立 (domain, sam) -> group 與 sam -> groups 索引
  const byDomainSam = new Map<string, AdObjectRow>();
  const bySam = new Map<string, AdObjectRow[]>();
  for (const g of groups) {
    const sam = (g.sam ?? g.name ?? '').toUpperCase();
    if (!sam) continue;
    byDomainSam.set(`${g.domain.toLowerCase()}|${sam}`, g);
    const list = bySam.get(sam) ?? [];
    list.push(g);
    bySam.set(sam, list);
  }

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
      const baseFlag = isBasePolicyRule(r);

      const matchedGuids = new Set<string>();
      for (const su of r.sourceUsers) {
        const parsed = parsePolicySourceUser(su, input.netbiosMap);
        if (!parsed) continue;
        if (parsed.domain) {
          const hit = byDomainSam.get(`${parsed.domain}|${parsed.sam}`);
          if (hit) matchedGuids.add(hit.objectGuid.toLowerCase());
        } else if (!parsed.netbios) {
          for (const hit of bySam.get(parsed.sam) ?? []) {
            matchedGuids.add(hit.objectGuid.toLowerCase());
          }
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
    const autoKind: AdVpnGroupKind =
      BASE_GROUP_NAME_RE.test(sam) || matched.some((m) => m.isBase) ? 'base' : 'access';
    const kind: AdVpnGroupKind = saved?.isManualKind ? saved.kind : autoKind;

    const paRules = matched.map((m) => m.info);
    const paRuleNames = input.policySnap ? paRules.map((r) => r.name) : (saved?.paRules ?? []);
    const masked = maskDescription(g.description);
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
