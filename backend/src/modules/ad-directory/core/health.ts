/**
 * AD 網域物件健康檢查盤點純函式(AO-3;docs/AD-OBJECT-VPN-PLAN.md §7、§11 Q16/Q17):
 *   1. disabledInGroups: 停用帳號仍在群組
 *   2. staleUsers: 久未登入使用者(預設 90 天,可調,下限 30)
 *   3. staleComputers: 久未登入電腦
 *   4. passwordNeverExpires: 密碼永不過期(啟用帳號)
 *   5. passwordNotRequired: 不需密碼(啟用帳號)
 *   6. emptyGroups: 空群組(有效成員數 = 0)
 *   7. privilegedMembers: 特權群組成員(含巢狀深度)
 *   8. recentGroupChanges: 近 30 天群組異動
 *   9. descriptionSuspectedPassword: 說明欄疑似含密碼(Q17:一律遮罩、絕不回傳明文說明)
 */
import {
  decodeAdFlags,
  isAccountLockedOut,
  type AdGroupMemberRow,
  type AdObjectChangeRow,
  type AdObjectRow,
} from '../../../infra/db/ad-directory.js';
import { isAccountExpired, isResignedOu, objectHasSuspectedPassword } from './mask.js';
import { buildMembershipGraph, type MembershipGraph } from './ou-tree.js';
import { normalizeComputerName, type SmartItCrossRefSnapshot } from '../../endpoints/service.js';

const DAY_MS = 86_400_000;
/** AD userAccountControl: SERVER_TRUST_ACCOUNT (Domain Controller) */
const AD_FLAG_SERVER_TRUST_ACCOUNT = 0x2000;
const DC_GROUP_NAMES = new Set(['domain controllers', 'read-only domain controllers']);

export interface HealthObjectRef {
  objectGuid: string;
  domain: string;
  objectClass: AdObjectRow['objectClass'];
  sam: string | null;
  name: string | null;
  displayName: string | null;
  department: string | null;
  ouPath: string;
}

export interface DisabledInGroupItem extends HealthObjectRef {
  disabled: boolean;
  expired: boolean;
  resignedOu: boolean;
  groups: { groupGuid: string; name: string; isVpnGroup: boolean }[];
}

export interface StaleObjectItem extends HealthObjectRef {
  lastLogonAt: string | null;
  createdAt: string | null;
  inactiveDays: number | null;
  os: string | null;
}

export interface PasswordFlagItem extends HealthObjectRef {
  pwdLastSetAt: string | null;
  lastLogonAt: string | null;
  lockedOut: boolean | null;
}

export interface EmptyGroupItem extends HealthObjectRef {
  groupScope: AdObjectRow['groupScope'];
  groupSecurity: boolean | null;
  isVpnGroup: boolean;
}

export interface PrivilegedMemberItem {
  groupGuid: string;
  groupName: string;
  domain: string;
  member: HealthObjectRef;
  disabled: boolean;
  minDepth: number;
  lastLogonAt: string | null;
}

export interface RecentGroupChangeItem {
  id: number;
  occurredAt: string;
  domain: string;
  changeType: 'member_add' | 'member_remove';
  groupGuid: string;
  groupName: string;
  memberGuid: string | null;
  memberName: string | null;
  memberSam: string | null;
  source: string;
}

export interface DescriptionSuspectItem extends HealthObjectRef {
  /** Q17: 絕不回傳原始 description 明文 */
  maskedNotice: string;
}

/** AO-7 S2: AD 啟用且近期活躍的電腦/伺服器未出現在 SmartIT(已排除 DC) */
export interface AdComputerNotInSmartItItem extends HealthObjectRef {
  dnsHostName: string | null;
  os: string | null;
  osVersion: string | null;
  lastLogonAt: string | null;
  isServer: boolean;
}

/** AO-7 S3: SmartIT 端點對應的 AD 使用者為停用 / 到期 / 離職 OU */
export interface SmartItDisabledUserItem {
  serial: string;
  computerName: string;
  ip: string | null;
  domain: string | null;
  smartItUserAccount: string;
  smartItUserName: string | null;
  smartItDepartment: string | null;
  agentOnline: boolean;
  agentLastCheckAt: string | null;
  auditAt: string | null;
  adObjectGuid: string;
  adDomain: string;
  adSam: string;
  adDisplayName: string | null;
  adOuPath: string;
  reasons: ('disabled' | 'expired' | 'resigned-ou')[];
}

export interface AdHealthChecksResult {
  staleDays: number;
  checkedAt: string;
  privilegedGroupNames: string[];
  smartItAvailable: boolean;
  smartItNotice: string | null;
  summary: {
    disabledInGroups: number;
    staleUsers: number;
    staleComputers: number;
    passwordNeverExpires: number;
    passwordNotRequired: number;
    emptyGroups: number;
    privilegedMembers: number;
    recentGroupChanges: number;
    descriptionSuspectedPassword: number;
    adComputersNotInSmartIt: number;
    adServersNotInSmartIt: number;
    smartItDisabledUsers: number;
  };
  disabledInGroups: DisabledInGroupItem[];
  staleUsers: StaleObjectItem[];
  staleComputers: StaleObjectItem[];
  passwordNeverExpires: PasswordFlagItem[];
  passwordNotRequired: PasswordFlagItem[];
  emptyGroups: EmptyGroupItem[];
  privilegedMembers: PrivilegedMemberItem[];
  recentGroupChanges: RecentGroupChangeItem[];
  descriptionSuspectedPassword: DescriptionSuspectItem[];
  adComputersNotInSmartIt: AdComputerNotInSmartItItem[];
  adServersNotInSmartIt: AdComputerNotInSmartItItem[];
  smartItDisabledUsers: SmartItDisabledUserItem[];
}

const toRef = (o: AdObjectRow): HealthObjectRef => ({
  objectGuid: o.objectGuid,
  domain: o.domain,
  objectClass: o.objectClass,
  sam: o.sam,
  name: o.name,
  displayName: o.displayName,
  department: o.department,
  ouPath: o.ouPath,
});

function daysSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / DAY_MS));
}

function isServerOs(os: string | null): boolean {
  return Boolean(os && /\bserver\b/i.test(os));
}

/** AO-7 S2: 辨識 Domain Controller(不納管 SmartIT,須排除於未納管 Server 異常之外) */
function isDomainController(
  o: AdObjectRow,
  graph: MembershipGraph,
  byGuid: ReadonlyMap<string, AdObjectRow>,
  knownDcHosts?: ReadonlySet<string>,
): boolean {
  if ((o.flags & AD_FLAG_SERVER_TRUST_ACCOUNT) !== 0) return true;
  if (o.ouPath.split('/').some((seg) => seg.trim().toLowerCase() === 'domain controllers')) return true;
  if (/(?:^|,)ou=domain controllers(?:,|$)/i.test(o.dn)) return true;
  const norm = normalizeComputerName(o.name ?? o.sam ?? o.dnsHostName);
  if (norm && knownDcHosts?.has(norm)) return true;
  const guid = o.objectGuid.toLowerCase();
  for (const gGuid of graph.groupsByMember.get(guid) ?? []) {
    const g = byGuid.get(gGuid);
    if (!g) continue;
    if (DC_GROUP_NAMES.has((g.name ?? '').trim().toLowerCase()) || DC_GROUP_NAMES.has((g.sam ?? '').trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function computeAdHealthChecks(input: {
  objects: readonly AdObjectRow[];
  members: readonly AdGroupMemberRow[];
  recentGroupChanges: readonly AdObjectChangeRow[];
  vpnGroupGuids: ReadonlySet<string>;
  privilegedGroups: readonly string[];
  resignedOus: readonly string[];
  staleDays: number;
  lockoutDurationMin: number;
  nowMs: number;
  smartIt?: SmartItCrossRefSnapshot | null;
  knownDcHosts?: ReadonlySet<string>;
  netbiosMap?: Readonly<Record<string, string>>;
  /** P2:Windows 內建 / 預設群組名稱(位於 CN=Builtin、CN=Users 時不列「說明欄疑似含密碼」) */
  builtinGroups?: readonly string[];
}): AdHealthChecksResult {
  const nowDate = new Date(input.nowMs);
  const active = input.objects.filter((o) => o.deletedAt === null);
  const byGuid = new Map(active.map((o) => [o.objectGuid.toLowerCase(), o]));
  const activeGuids = new Set(byGuid.keys());
  const graph = buildMembershipGraph(input.members, activeGuids);

  const privNameSet = new Set(input.privilegedGroups.map((g) => g.trim().toLowerCase()).filter(Boolean));
  const staleCutoffMs = input.nowMs - input.staleDays * DAY_MS;

  const disabledInGroups: DisabledInGroupItem[] = [];
  const staleUsers: StaleObjectItem[] = [];
  const staleComputers: StaleObjectItem[] = [];
  const passwordNeverExpires: PasswordFlagItem[] = [];
  const passwordNotRequired: PasswordFlagItem[] = [];
  const emptyGroups: EmptyGroupItem[] = [];
  const privilegedMembers: PrivilegedMemberItem[] = [];
  const descriptionSuspectedPassword: DescriptionSuspectItem[] = [];
  const adComputersNotInSmartIt: AdComputerNotInSmartItItem[] = [];
  const adServersNotInSmartIt: AdComputerNotInSmartItItem[] = [];
  const smartItDisabledUsers: SmartItDisabledUserItem[] = [];
  const smartItAvailable = Boolean(input.smartIt?.available);
  const smartItNotice = smartItAvailable
    ? null
    : (input.smartIt?.notice ?? 'SmartIT 無法連線，僅 SmartIT 相關健康檢查項目暫時無法顯示');
  const usersByDomainSam = new Map<string, AdObjectRow>();
  const usersBySamAll = new Map<string, AdObjectRow[]>();

  for (const o of active) {
    const guid = o.objectGuid.toLowerCase();
    const flags = decodeAdFlags(o.flags);

    // 9. 說明欄疑似含密碼(Q17: 只列帳號/物件,絕不回明文)
    if (objectHasSuspectedPassword(o, input.builtinGroups ?? [])) {
      descriptionSuspectedPassword.push({
        ...toRef(o),
        maskedNotice: '說明欄疑似包含密碼關鍵字，已遮罩；請至 ADUC 檢視並清除',
      });
    }

    if (o.objectClass === 'user') {
      if (o.sam) {
        const samU = o.sam.trim().toUpperCase();
        usersByDomainSam.set(`${o.domain.toLowerCase()}|${samU}`, o);
        const arr = usersBySamAll.get(samU) ?? [];
        arr.push(o);
        usersBySamAll.set(samU, arr);
      }
      const expired = isAccountExpired(o.accountExpiresAt, input.nowMs);
      const resigned = isResignedOu(o.ouPath, input.resignedOus);

      // 1. 停用 / 到期 / 離職 OU 帳號仍在群組
      if (flags.disabled || expired || resigned) {
        const directGroups = graph.groupsByMember.get(guid) ?? [];
        if (directGroups.length > 0) {
          disabledInGroups.push({
            ...toRef(o),
            disabled: flags.disabled,
            expired,
            resignedOu: resigned,
            groups: directGroups
              .map((gg) => {
                const gObj = byGuid.get(gg);
                return {
                  groupGuid: gg,
                  name: gObj?.name ?? gObj?.sam ?? gg,
                  isVpnGroup: input.vpnGroupGuids.has(gg),
                };
              })
              .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')),
          });
        }
      } else {
        // 啟用使用者:久未登入、密碼永不過期、不需密碼
        const logonMs = o.lastLogonAt ? Date.parse(o.lastLogonAt) : NaN;
        const createdMs = o.createdAt ? Date.parse(o.createdAt) : NaN;
        const isStale = Number.isFinite(logonMs)
          ? logonMs < staleCutoffMs
          : !Number.isFinite(createdMs) || createdMs < staleCutoffMs;
        if (isStale) {
          staleUsers.push({
            ...toRef(o),
            lastLogonAt: o.lastLogonAt,
            createdAt: o.createdAt,
            inactiveDays: daysSince(o.lastLogonAt ?? o.createdAt, input.nowMs),
            os: null,
          });
        }

        const lockedOut = isAccountLockedOut(o.lockoutKnown, o.lockoutAt, input.lockoutDurationMin, nowDate);
        if (flags.passwordNeverExpires) {
          passwordNeverExpires.push({
            ...toRef(o),
            pwdLastSetAt: o.pwdLastSetAt,
            lastLogonAt: o.lastLogonAt,
            lockedOut,
          });
        }
        if (flags.passwordNotRequired) {
          passwordNotRequired.push({
            ...toRef(o),
            pwdLastSetAt: o.pwdLastSetAt,
            lastLogonAt: o.lastLogonAt,
            lockedOut,
          });
        }
      }
    } else if (o.objectClass === 'computer') {
      if (!flags.disabled) {
        const logonMs = o.lastLogonAt ? Date.parse(o.lastLogonAt) : NaN;
        const createdMs = o.createdAt ? Date.parse(o.createdAt) : NaN;
        const isStale = Number.isFinite(logonMs)
          ? logonMs < staleCutoffMs
          : !Number.isFinite(createdMs) || createdMs < staleCutoffMs;
        if (isStale) {
          staleComputers.push({
            ...toRef(o),
            lastLogonAt: o.lastLogonAt,
            createdAt: o.createdAt,
            inactiveDays: daysSince(o.lastLogonAt ?? o.createdAt, input.nowMs),
            os: o.os,
          });
        } else if (
          smartItAvailable &&
          input.smartIt &&
          Number.isFinite(logonMs) &&
          logonMs >= staleCutoffMs &&
          !isDomainController(o, graph, byGuid, input.knownDcHosts)
        ) {
          // AO-7 S2: 啟用且近 staleDays 天內曾登入 AD、非 DC,但不在 SmartIT 清單
          const norm = normalizeComputerName(o.name ?? o.sam ?? o.dnsHostName);
          if (norm && !input.smartIt.byName.has(norm)) {
            const server = isServerOs(o.os);
            const item: AdComputerNotInSmartItItem = {
              ...toRef(o),
              dnsHostName: o.dnsHostName,
              os: o.os,
              osVersion: o.osVersion,
              lastLogonAt: o.lastLogonAt,
              isServer: server,
            };
            if (server) adServersNotInSmartIt.push(item);
            else adComputersNotInSmartIt.push(item);
          }
        }
      }
    } else if (o.objectClass === 'group') {
      const eff = graph.effectiveMembers(guid);
      // 6. 空群組
      if (eff.size === 0) {
        emptyGroups.push({
          ...toRef(o),
          groupScope: o.groupScope,
          groupSecurity: o.groupSecurity,
          isVpnGroup: input.vpnGroupGuids.has(guid),
        });
      }
      // 7. 特權群組成員
      const nameKey = (o.name ?? '').trim().toLowerCase();
      const samKey = (o.sam ?? '').trim().toLowerCase();
      if (privNameSet.has(nameKey) || privNameSet.has(samKey)) {
        for (const [mGuid, depth] of eff.entries()) {
          const mObj = byGuid.get(mGuid);
          if (!mObj || mObj.objectClass === 'group') continue;
          const mFlags = decodeAdFlags(mObj.flags);
          privilegedMembers.push({
            groupGuid: guid,
            groupName: o.name ?? o.sam ?? guid,
            domain: o.domain,
            member: toRef(mObj),
            disabled: mFlags.disabled,
            minDepth: depth,
            lastLogonAt: mObj.lastLogonAt,
          });
        }
      }
    }
  }

  // 8. 近 30 天群組異動
  const recentGroupChanges: RecentGroupChangeItem[] = input.recentGroupChanges
    .filter((c) => c.changeType === 'member_add' || c.changeType === 'member_remove')
    .map((c) => {
      const gObj = byGuid.get(c.objectGuid.toLowerCase());
      const mObj = c.relatedGuid ? byGuid.get(c.relatedGuid.toLowerCase()) : undefined;
      return {
        id: c.id,
        occurredAt: c.occurredAt,
        domain: c.domain,
        changeType: c.changeType as 'member_add' | 'member_remove',
        groupGuid: c.objectGuid,
        groupName: gObj?.name ?? gObj?.sam ?? c.objectGuid,
        memberGuid: c.relatedGuid,
        memberName: mObj?.displayName ?? mObj?.name ?? mObj?.sam ?? c.relatedGuid,
        memberSam: mObj?.sam ?? null,
        source: c.source,
      };
    });

  // AO-7 S3: SmartIT 端點對應的 AD 使用者為停用 / 到期 / 離職 OU
  if (smartItAvailable && input.smartIt) {
    const netbiosMap = input.netbiosMap ?? {};
    for (const ep of input.smartIt.endpoints) {
      const rawAcc = ep.userAccount?.trim();
      if (!rawAcc) continue;
      let accDomain: string | null = null;
      let sam = rawAcc.toUpperCase();
      const slash = rawAcc.indexOf('\\');
      if (slash > 0) {
        const prefix = rawAcc.slice(0, slash).trim().toLowerCase();
        accDomain = netbiosMap[prefix] ?? prefix;
        sam = rawAcc.slice(slash + 1).trim().toUpperCase();
      } else if (rawAcc.includes('@')) {
        const at = rawAcc.indexOf('@');
        sam = rawAcc.slice(0, at).trim().toUpperCase();
        accDomain = rawAcc.slice(at + 1).trim().toLowerCase() || null;
      } else if (ep.domain?.trim()) {
        const domKey = ep.domain.trim().toLowerCase();
        accDomain = netbiosMap[domKey] ?? domKey;
      }
      if (!sam) continue;

      let adUser: AdObjectRow | null = null;
      if (accDomain) {
        adUser = usersByDomainSam.get(`${accDomain}|${sam}`) ?? null;
      }
      if (!adUser) {
        const candidates = usersBySamAll.get(sam) ?? [];
        if (candidates.length === 1 && (!accDomain || candidates[0]!.domain.toLowerCase() === accDomain)) {
          adUser = candidates[0]!;
        }
      }
      if (!adUser) continue;

      const uFlags = decodeAdFlags(adUser.flags);
      const expired = isAccountExpired(adUser.accountExpiresAt, input.nowMs);
      const resigned = isResignedOu(adUser.ouPath, input.resignedOus);
      const reasons: ('disabled' | 'expired' | 'resigned-ou')[] = [];
      if (uFlags.disabled) reasons.push('disabled');
      if (expired) reasons.push('expired');
      if (resigned) reasons.push('resigned-ou');
      if (!reasons.length) continue;

      smartItDisabledUsers.push({
        serial: ep.serial,
        computerName: ep.computerName,
        ip: ep.ip,
        domain: ep.domain,
        smartItUserAccount: rawAcc,
        smartItUserName: ep.userName,
        smartItDepartment: ep.department,
        agentOnline: ep.agentOnline,
        agentLastCheckAt: ep.agentLastCheckAt,
        auditAt: ep.auditAt,
        adObjectGuid: adUser.objectGuid,
        adDomain: adUser.domain,
        adSam: adUser.sam ?? sam,
        adDisplayName: adUser.displayName ?? adUser.name ?? null,
        adOuPath: adUser.ouPath,
        reasons,
      });
    }
  }

  // 穩定排序
  staleUsers.sort((a, b) => (b.inactiveDays ?? 0) - (a.inactiveDays ?? 0));
  staleComputers.sort((a, b) => (b.inactiveDays ?? 0) - (a.inactiveDays ?? 0));
  disabledInGroups.sort((a, b) => b.groups.length - a.groups.length || (a.sam ?? '').localeCompare(b.sam ?? ''));
  emptyGroups.sort((a, b) => Number(b.isVpnGroup) - Number(a.isVpnGroup) || (a.name ?? '').localeCompare(b.name ?? '', 'zh-Hant'));
  privilegedMembers.sort((a, b) => a.groupName.localeCompare(b.groupName) || a.minDepth - b.minDepth || (a.member.sam ?? '').localeCompare(b.member.sam ?? ''));
  adComputersNotInSmartIt.sort((a, b) => (b.lastLogonAt ?? '').localeCompare(a.lastLogonAt ?? '') || (a.name ?? '').localeCompare(b.name ?? ''));
  adServersNotInSmartIt.sort((a, b) => (b.lastLogonAt ?? '').localeCompare(a.lastLogonAt ?? '') || (a.name ?? '').localeCompare(b.name ?? ''));
  smartItDisabledUsers.sort((a, b) => Number(b.agentOnline) - Number(a.agentOnline) || (b.agentLastCheckAt ?? '').localeCompare(a.agentLastCheckAt ?? '') || a.computerName.localeCompare(b.computerName));

  return {
    staleDays: input.staleDays,
    checkedAt: nowDate.toISOString(),
    privilegedGroupNames: [...input.privilegedGroups],
    smartItAvailable,
    smartItNotice,
    summary: {
      disabledInGroups: disabledInGroups.length,
      staleUsers: staleUsers.length,
      staleComputers: staleComputers.length,
      passwordNeverExpires: passwordNeverExpires.length,
      passwordNotRequired: passwordNotRequired.length,
      emptyGroups: emptyGroups.length,
      privilegedMembers: privilegedMembers.length,
      recentGroupChanges: recentGroupChanges.length,
      descriptionSuspectedPassword: descriptionSuspectedPassword.length,
      adComputersNotInSmartIt: adComputersNotInSmartIt.length,
      adServersNotInSmartIt: adServersNotInSmartIt.length,
      smartItDisabledUsers: smartItDisabledUsers.length,
    },
    disabledInGroups,
    staleUsers,
    staleComputers,
    passwordNeverExpires,
    passwordNotRequired,
    emptyGroups,
    privilegedMembers,
    recentGroupChanges,
    descriptionSuspectedPassword,
    adComputersNotInSmartIt,
    adServersNotInSmartIt,
    smartItDisabledUsers,
  };
}
