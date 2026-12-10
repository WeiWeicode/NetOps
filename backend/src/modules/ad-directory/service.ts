/**
 * AD 目錄同步狀態與立即同步服務層(AO-2c;docs/AD-OBJECT-VPN-PLAN.md §4.2、§7、§8):
 *   - status():整合 SQL Server 各網域物件數 / 最近同步紀錄與 Redis Agent 心跳 directory 狀態;尚無任何快照回 424 NETOPS_AD_DIRECTORY_NOT_SYNCED
 *   - requestResync():設定 netops:ad:dir:resync:{domain} 旗標並強制 5 分鐘冷卻(429 NETOPS_AD_RESYNC_COOLDOWN 帶 details.retryAfter)
 */
import { AppError } from '../../errors.js';
import type { AdDirectoryDomainSummary, AdDirectoryStore, AdSyncRunRow } from '../../infra/db/ad-directory.js';
import { AD_DIR_RESYNC_COOLDOWN_SECONDS, type AdDirectoryRedis } from '../../infra/redis/ad-directory.js';
import type { AdHeartbeatRaw, AdStatusRedis } from '../../infra/redis/ad-status.js';
import { agentState, type AgentState } from '../ad/agents.js';

/** 超過 1 小時沒有成功同步標為 stale(企劃 §7) */
export const DIRECTORY_STALE_MS = 60 * 60_000;

const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export interface AgentDirectoryHeartbeat {
  enabled: boolean;
  lastSyncAt: string | null;
  lastSyncKind: 'full' | 'incremental' | null;
  lastFullSyncAt: string | null;
  lastError: string;
  objectCount: number | null;
  pendingSegments: number | null;
  skippedObjects: number | null;
}

export interface DirectoryAgentSummary {
  computer: string;
  domain: string;
  state: AgentState;
  updatedAt: string | null;
  agentVersion: string;
  directory: AgentDirectoryHeartbeat | null;
}

export interface DirectoryDomainStatusItem extends AdDirectoryDomainSummary {
  stale: boolean;
  resyncPending: boolean;
  resyncCooldownSec: number;
  agents: DirectoryAgentSummary[];
}

export interface DirectoryStatusResponse {
  domains: DirectoryDomainStatusItem[];
  recentRuns: AdSyncRunRow[];
  checkedAt: string;
}

export interface DirectoryResyncResponse {
  ok: true;
  domain: string;
  queued: true;
  cooldownSec: number;
  requestedAt: string;
}

export interface AdDirectoryServiceDeps {
  store: AdDirectoryStore | null;
  dirRedis: AdDirectoryRedis | null;
  statusRedis: AdStatusRedis | null;
  heartbeat: { staleSec: number; offlineSec: number };
  resyncCooldownSec?: number;
  now?: () => number;
}

export interface AdDirectoryService {
  status(): Promise<DirectoryStatusResponse>;
  requestResync(domain?: string): Promise<DirectoryResyncResponse>;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const cleanText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max) : '');
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isoOrNull = (v: unknown): string | null => {
  const s = cleanText(v, 40);
  return s && Number.isFinite(Date.parse(s)) ? s : null;
};

/** 由 DC 心跳 Hash 提取白名單 directory 狀態(純函式,不暴露原始 JSON 其他欄位) */
export function extractAgentDirectorySummary(
  hb: AdHeartbeatRaw,
  opts: { now: number; staleSec: number; offlineSec: number },
): DirectoryAgentSummary {
  const f = hb.fields;
  let data: Record<string, unknown> = {};
  if (f.data) {
    try {
      const parsed = JSON.parse(f.data);
      if (isObj(parsed)) data = parsed;
    } catch {
      // 忽略損壞的心跳 JSON
    }
  }
  const updatedAt = isoOrNull(f.updatedAt);
  const ageSec = updatedAt ? Math.max(0, Math.floor((opts.now - Date.parse(updatedAt)) / 1000)) : null;

  let directory: AgentDirectoryHeartbeat | null = null;
  if (isObj(data.directory) && typeof data.directory.enabled === 'boolean') {
    const d = data.directory;
    const enabled = data.directory.enabled;
    const kind = d.lastSyncKind === 'full' || d.lastSyncKind === 'incremental' ? d.lastSyncKind : null;
    directory = {
      enabled,
      lastSyncAt: isoOrNull(d.lastSyncAt),
      lastSyncKind: kind,
      lastFullSyncAt: isoOrNull(d.lastFullSyncAt),
      lastError: cleanText(d.lastError, 300),
      objectCount: numOrNull(d.objectCount),
      pendingSegments: numOrNull(d.pendingSegments),
      skippedObjects: numOrNull(d.skippedObjects),
    };
  }

  return {
    computer: hb.computer,
    domain: cleanText(f.domain, 253).toLowerCase(),
    state: agentState(ageSec, opts.staleSec, opts.offlineSec),
    updatedAt,
    agentVersion: cleanText(f.agentVersion, 32),
    directory,
  };
}

export function createAdDirectoryService(deps: AdDirectoryServiceDeps): AdDirectoryService {
  const now = deps.now ?? Date.now;
  const cooldownSec = deps.resyncCooldownSec ?? AD_DIR_RESYNC_COOLDOWN_SECONDS;

  async function readHeartbeatsSafe(nowMs: number): Promise<DirectoryAgentSummary[]> {
    if (!deps.statusRedis) return [];
    try {
      const raw = await deps.statusRedis.heartbeats();
      return raw.map((hb) =>
        extractAgentDirectorySummary(hb, {
          now: nowMs,
          staleSec: deps.heartbeat.staleSec,
          offlineSec: deps.heartbeat.offlineSec,
        }),
      );
    } catch {
      return [];
    }
  }

  return {
    async status() {
      if (!deps.store) {
        throw new AppError(424, 'NETOPS_DB_UNAVAILABLE', 'NetOps 資料庫尚未啟用或無法連線');
      }
      const nowMs = now();
      const [dbDomains, recentRuns, agents] = await Promise.all([
        deps.store.listDomainStatuses(),
        deps.store.listRecentSyncRuns(undefined, 20),
        readHeartbeatsSafe(nowMs),
      ]);

      const hasSyncedSnapshot = dbDomains.some(
        (d) =>
          d.counts.total > 0 ||
          d.lastFullRun !== null ||
          d.lastRun?.status === 'ok' ||
          d.lastRun?.status === 'warning',
      );
      if (!hasSyncedSnapshot) {
        throw new AppError(
          424,
          'NETOPS_AD_DIRECTORY_NOT_SYNCED',
          '尚無任何 AD 目錄同步快照',
          recentRuns.length > 0 ? { recentRuns } : undefined,
        );
      }

      const agentsByDomain = new Map<string, DirectoryAgentSummary[]>();
      for (const a of agents) {
        if (!a.domain) continue;
        const list = agentsByDomain.get(a.domain) ?? [];
        list.push(a);
        agentsByDomain.set(a.domain, list);
      }

      const domains: DirectoryDomainStatusItem[] = await Promise.all(
        dbDomains.map(async (d) => {
          let resyncPending = false;
          let resyncCooldownSec = 0;
          if (deps.dirRedis) {
            try {
              const st = await deps.dirRedis.getResyncState(d.domain);
              resyncPending = st.pending;
              resyncCooldownSec = st.cooldownRemainingSec;
            } catch {
              // Redis 暫時異常不影響資料庫狀態查詢
            }
          }
          const lastMs = d.lastRun ? Date.parse(d.lastRun.finishedAt) : NaN;
          const stale =
            !d.lastRun ||
            !Number.isFinite(lastMs) ||
            nowMs - lastMs > DIRECTORY_STALE_MS ||
            d.lastRun.status === 'failed' ||
            d.lastRun.status === 'discarded';
          return {
            ...d,
            stale,
            resyncPending,
            resyncCooldownSec,
            agents: agentsByDomain.get(d.domain) ?? [],
          };
        }),
      );

      return {
        domains,
        recentRuns,
        checkedAt: new Date(nowMs).toISOString(),
      };
    },

    async requestResync(rawDomain) {
      if (!deps.dirRedis) {
        throw new AppError(424, 'NETOPS_REDIS_UNAVAILABLE', 'netops-redis 暫時無法使用');
      }
      const nowMs = now();
      let domain = rawDomain?.trim().toLowerCase() ?? '';
      if (domain) {
        if (!DOMAIN_RE.test(domain)) {
          throw new AppError(400, 'VALIDATION_FAILED', 'domain 格式錯誤', [{ field: 'domain', message: '請輸入合法的 AD 網域 DNS 名稱' }]);
        }
      } else {
        // 未指定 domain 時嘗試從已同步網域或啟用目錄同步的心跳自動推導
        const candidates = new Set<string>();
        if (deps.store) {
          try {
            const list = await deps.store.listDomainStatuses();
            for (const d of list) candidates.add(d.domain.toLowerCase());
          } catch {
            // DB 不可用時改由心跳推導
          }
        }
        if (candidates.size === 0) {
          const agents = await readHeartbeatsSafe(nowMs);
          for (const a of agents) {
            if (a.domain && a.directory?.enabled) candidates.add(a.domain.toLowerCase());
          }
        }
        if (candidates.size === 0) {
          throw new AppError(424, 'NETOPS_AD_DIRECTORY_NOT_SYNCED', '尚無已納管的 AD 目錄網域,請指定 domain 或確認 Agent 已啟用目錄同步');
        }
        if (candidates.size > 1) {
          throw new AppError(400, 'VALIDATION_FAILED', '有多個已納管的 AD 網域,請明確指定 domain', [
            { field: 'domain', message: `請選擇其一:${[...candidates].sort().join(', ')}` },
          ]);
        }
        domain = [...candidates][0]!;
      }

      let res;
      try {
        res = await deps.dirRedis.requestResync(domain, cooldownSec);
      } catch (err) {
        throw Object.assign(new AppError(424, 'NETOPS_REDIS_UNAVAILABLE', 'netops-redis 暫時無法使用'), { cause: err });
      }
      if (!res.accepted) {
        throw new AppError(
          429,
          'NETOPS_AD_RESYNC_COOLDOWN',
          `網域 ${domain} 立即同步冷卻中,請於 ${res.retryAfterSec} 秒後再試`,
          { retryAfter: res.retryAfterSec },
        );
      }

      return {
        ok: true,
        domain,
        queued: true,
        cooldownSec,
        requestedAt: new Date(nowMs).toISOString(),
      };
    },
  };
}
