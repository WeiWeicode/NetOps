/**
 * AD OU 樹建構與群組成員遞迴展開純函式(AO-3 / AO-4;docs/AD-OBJECT-VPN-PLAN.md §5.2、§7):
 *   - 依 (domain, ouPath) 建構階層式 OU 樹並累計子樹物件數
 *   - 記憶體內 BFS 展開群組有效成員與物件隸屬群組(防循環、深度上限 10)
 */
import { MAX_GROUP_NESTING_DEPTH, type AdGroupMemberRow, type AdObjectRow } from '../../../infra/db/ad-directory.js';

export interface OuCounts {
  total: number;
  users: number;
  groups: number;
  computers: number;
  ous: number;
}

export interface OuTreeNode {
  domain: string;
  /** 網域根為空字串 "",子 OU 為 "IT"、"IT/Infra" */
  path: string;
  name: string;
  hasGpLink: boolean | null;
  /** 含子 OU 的累計物件數 */
  counts: OuCounts;
  /** 只含此層的直接物件數 */
  directCounts: OuCounts;
  children: OuTreeNode[];
}

const zeroCounts = (): OuCounts => ({ total: 0, users: 0, groups: 0, computers: 0, ous: 0 });

function addClass(c: OuCounts, cls: AdObjectRow['objectClass']): void {
  c.total++;
  if (cls === 'user') c.users++;
  else if (cls === 'group') c.groups++;
  else if (cls === 'computer') c.computers++;
  else if (cls === 'organizationalUnit') c.ous++;
}

function sumCounts(target: OuCounts, child: OuCounts): void {
  target.total += child.total;
  target.users += child.users;
  target.groups += child.groups;
  target.computers += child.computers;
  target.ous += child.ous;
}

export function buildOuTree(objects: readonly AdObjectRow[]): OuTreeNode[] {
  const domainMap = new Map<string, Map<string, OuTreeNode>>();

  const ensureNode = (domain: string, path: string): OuTreeNode => {
    const d = domain.toLowerCase();
    let byPath = domainMap.get(d);
    if (!byPath) {
      byPath = new Map();
      domainMap.set(d, byPath);
    }
    let node = byPath.get(path);
    if (!node) {
      const name = path === '' ? d : path.split('/').pop()!;
      node = {
        domain: d,
        path,
        name,
        hasGpLink: null,
        counts: zeroCounts(),
        directCounts: zeroCounts(),
        children: [],
      };
      byPath.set(path, node);
    }
    return node;
  };

  for (const obj of objects) {
    if (obj.deletedAt !== null) continue;
    const domain = obj.domain.toLowerCase();
    ensureNode(domain, '');
    const rawPath = obj.ouPath.trim().replace(/^\/+|\/+$/g, '');
    if (rawPath) {
      const parts = rawPath.split('/');
      let cur = '';
      for (const p of parts) {
        cur = cur ? `${cur}/${p}` : p;
        ensureNode(domain, cur);
      }
    }
    const target = ensureNode(domain, rawPath);
    if (obj.objectClass === 'organizationalUnit') {
      target.hasGpLink = obj.hasGpLink;
      // OU 本身歸屬到其父節點的 directCounts(避免在自身重複計入或漏計)
      const parentPath = rawPath.includes('/') ? rawPath.slice(0, rawPath.lastIndexOf('/')) : '';
      const parent = ensureNode(domain, parentPath);
      addClass(parent.directCounts, 'organizationalUnit');
    } else {
      addClass(target.directCounts, obj.objectClass);
    }
  }

  const roots: OuTreeNode[] = [];
  for (const [, byPath] of [...domainMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const root = byPath.get('')!;
    for (const [p, node] of byPath.entries()) {
      if (p === '') continue;
      const parentPath = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      const parent = byPath.get(parentPath) ?? root;
      parent.children.push(node);
    }

    const finalize = (n: OuTreeNode): void => {
      n.children.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
      n.counts = { ...n.directCounts };
      for (const ch of n.children) {
        finalize(ch);
        sumCounts(n.counts, ch.counts);
      }
    };
    finalize(root);
    roots.push(root);
  }
  return roots;
}

export interface MembershipGraph {
  /** groupGuid -> 直接 memberGuid 清單 */
  membersByGroup: Map<string, string[]>;
  /** memberGuid -> 直接 groupGuid 清單 */
  groupsByMember: Map<string, string[]>;
  /** 展開群組所有有效成員(BFS,含巢狀、防循環、深度上限 10) */
  effectiveMembers(groupGuid: string, maxDepth?: number): Map<string, number>;
  /** 展開物件隸屬的所有群組(BFS,含巢狀與中介群組,防循環、深度上限 10) */
  effectiveMemberOf(memberGuid: string, maxDepth?: number): { groupGuid: string; minDepth: number; viaGroupGuid: string | null }[];
}

export function buildMembershipGraph(
  edges: readonly AdGroupMemberRow[],
  activeGuids?: ReadonlySet<string>,
): MembershipGraph {
  const membersByGroup = new Map<string, string[]>();
  const groupsByMember = new Map<string, string[]>();

  for (const e of edges) {
    const g = e.groupGuid.toLowerCase();
    const m = e.memberGuid.toLowerCase();
    if (g === m) continue;
    if (activeGuids && (!activeGuids.has(g) || !activeGuids.has(m))) continue;
    const ml = membersByGroup.get(g);
    if (ml) ml.push(m);
    else membersByGroup.set(g, [m]);
    const gl = groupsByMember.get(m);
    if (gl) gl.push(g);
    else groupsByMember.set(m, [g]);
  }

  const effectiveMembers = (groupGuid: string, maxDepth = MAX_GROUP_NESTING_DEPTH): Map<string, number> => {
    const root = groupGuid.toLowerCase();
    const cap = Math.min(MAX_GROUP_NESTING_DEPTH, Math.max(1, Math.trunc(maxDepth)));
    const depths = new Map<string, number>();
    const queue: { guid: string; depth: number }[] = [{ guid: root, depth: 0 }];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.depth >= cap) continue;
      const children = membersByGroup.get(cur.guid);
      if (!children) continue;
      for (const m of children) {
        if (m === root) continue;
        const nextDepth = cur.depth + 1;
        if (!depths.has(m)) {
          depths.set(m, nextDepth);
          queue.push({ guid: m, depth: nextDepth });
        }
      }
    }
    return depths;
  };

  const effectiveMemberOf = (
    memberGuid: string,
    maxDepth = MAX_GROUP_NESTING_DEPTH,
  ): { groupGuid: string; minDepth: number; viaGroupGuid: string | null }[] => {
    const root = memberGuid.toLowerCase();
    const cap = Math.min(MAX_GROUP_NESTING_DEPTH, Math.max(1, Math.trunc(maxDepth)));
    const seen = new Map<string, { minDepth: number; viaGroupGuid: string | null }>();
    const queue: { guid: string; depth: number }[] = [{ guid: root, depth: 0 }];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.depth >= cap) continue;
      const parents = groupsByMember.get(cur.guid);
      if (!parents) continue;
      for (const g of parents) {
        if (g === root) continue;
        const nextDepth = cur.depth + 1;
        if (!seen.has(g)) {
          seen.set(g, { minDepth: nextDepth, viaGroupGuid: cur.depth === 0 ? null : cur.guid });
          queue.push({ guid: g, depth: nextDepth });
        }
      }
    }
    return [...seen.entries()]
      .map(([groupGuid, info]) => ({ groupGuid, ...info }))
      .sort((a, b) => a.minDepth - b.minDepth || a.groupGuid.localeCompare(b.groupGuid));
  };

  return { membersByGroup, groupsByMember, effectiveMembers, effectiveMemberOf };
}
