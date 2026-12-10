/**
 * SmartIT 端點稽核服務(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   - P7 USB / 周邊、軟體異動:直接查 SmartIT(不放進 15 分鐘端點快照),期間最長 90 天,超過 30 天才 UNION ALL _history
 *   - P8 外傳檔案統計(K2):僅統計筆數與容量、趨勢、排行與單日大量門檻,絕不查也不回傳檔名 / 網址 / 路徑
 *   - P9 軟體授權:獨立快取 15 分鐘(不進端點快照,避免拖慢既有端點冷載入);授權數為 0 或空顯示「未維護」不判超用
 *   - SmartIT 未設定回 503 NETOPS_SMARTIT_DISABLED;連不上回 424 NETOPS_SMARTIT_UNAVAILABLE(不回 5xx)
 */
import { AppError } from '../../errors.js';
import { SmartItDbError } from '../../infra/mssql/smartit.js';
import {
  MAX_AUDIT_EXPORT_ROWS,
  type SmartItAuditSource,
  type SmartItLicenseSnapshot,
} from '../../infra/mssql/smartit-audit.js';
import { indexPeople } from '../ip-names/smartit.js';
import {
  DEFAULT_BULK_UPLOAD_MB_PER_DAY,
  formatAuditDateTime,
  formatYmd8,
  isLicenseOverused,
  mapUsbPolicy,
  normalizeSoftwareBaseName,
  resolveAuditRange,
  SOFTWARE_CHANGE_TYPES,
  USB_CHANGE_TYPES,
  type UsbPolicyKind,
} from './audit-utils.js';

export interface AuditPerson {
  account: string | null;
  employeeId: string | null;
  name: string | null;
  department: string | null;
}

export interface UsbAuditItem {
  time: string | null;
  serial: string;
  computerName: string;
  user: AuditPerson;
  changeType: string;
  deviceName: string | null;
  volSerial: string | null;
  usbPolicy: UsbPolicyKind;
}

export interface UsbAuditResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  cards: { insertCount: number; computerCount: number; portableCount: number };
  items: UsbAuditItem[];
  total: number;
  page: number;
  pageSize: number;
  topComputers: { serial: string; computerName: string; count: number }[];
  topUsers: { account: string; name: string | null; department: string | null; count: number }[];
}

export interface SoftwareChangeItem {
  time: string | null;
  serial: string;
  computerName: string;
  user: AuditPerson;
  action: 'add' | 'remove';
  changeType: string;
  softwareName: string;
  publisher: string | null;
}

export interface SoftwareChangeResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  cards: { addCount: number; removeCount: number; computerCount: number };
  items: SoftwareChangeItem[];
  total: number;
  page: number;
  pageSize: number;
  topInstalled: { name: string; count: number }[];
}

export interface UploadDailyPoint {
  day: string;
  imCount: number;
  imBytes: number;
  webCount: number;
  webBytes: number;
  totalCount: number;
  totalBytes: number;
}

export interface UploadRankUser {
  account: string;
  name: string | null;
  department: string | null;
  count: number;
  bytes: number;
  imCount: number;
  webCount: number;
  maxDayBytes: number;
  maxDay: string | null;
  bulkDays: number;
  isBulk: boolean;
}

export interface UploadRankComputer {
  serial: string;
  computerName: string;
  count: number;
  bytes: number;
  imCount: number;
  webCount: number;
  maxDayBytes: number;
  maxDay: string | null;
  bulkDays: number;
  isBulk: boolean;
}

export interface UploadStatsResponse {
  from: string;
  to: string;
  includeHistory: boolean;
  bulkThresholdMb: number;
  cards: { totalCount: number; totalBytes: number; userCount: number; bulkUserCount: number };
  dailyTrend: UploadDailyPoint[];
  channels: { source: 'im' | 'web'; channel: string; count: number; bytes: number }[];
  topUsers: UploadRankUser[];
  topComputers: UploadRankComputer[];
}

export interface AuthorizedSoftwareItem {
  key: string;
  name: string;
  authorizeType: string | null;
  installedPcs: number;
  assignedLicenses: number;
  licenseCount: number | null;
  /** true = licenseCount 為 0 或 null(未維護),不判超用 */
  licenseUnmaintained: boolean;
  overused: boolean;
}

export interface LicenseOverviewResponse {
  generatedAt: string;
  authorized: AuthorizedSoftwareItem[];
  uncategorized: {
    items: { softwareName: string; publisher: string | null; installedPcs: number }[];
    total: number;
    page: number;
    pageSize: number;
  };
}

export interface SoftwareComputerItem {
  serial: string;
  computerName: string;
  ip: string | null;
  user: AuditPerson;
  softwareName: string | null;
  version: string | null;
  installDate: string | null;
}

export interface EndpointAuditService {
  usb(q: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number }): Promise<UsbAuditResponse>;
  usbExport(q: { from?: string; to?: string; changeType?: string; q?: string }): Promise<{ from: string; to: string; items: UsbAuditItem[] }>;
  softwareChanges(q: { from?: string; to?: string; changeType?: string; q?: string; page?: number; pageSize?: number }): Promise<SoftwareChangeResponse>;
  softwareChangesExport(q: { from?: string; to?: string; changeType?: string; q?: string }): Promise<{ from: string; to: string; items: SoftwareChangeItem[] }>;
  uploads(q: { from?: string; to?: string; sort?: 'bytes' | 'count' }): Promise<UploadStatsResponse>;
  licenses(q: { q?: string; page?: number; pageSize?: number; refresh?: boolean }): Promise<LicenseOverviewResponse>;
  softwareComputers(q: { kind: 'authorized' | 'uncategorized'; key: string }): Promise<{ items: SoftwareComputerItem[] }>;
}

const normAccount = (v: string | null | undefined) => String(v ?? '').trim().toUpperCase().replace(/^.*\\/, '').replace(/@.*$/, '');

/**
 * 驗收 F1:SmartIT 查詢失敗時 log 只有 reason='query',看不出原因。補記 SQL Server 錯誤編號與訊息
 * (單引號內的值一律遮成 '…',避免轉型錯誤把資料值〔帳號、電腦名稱〕寫進 log;最多 200 字)。
 */
export function sqlErrorDetail(err: unknown): { sqlNumber?: number; sqlMessage?: string } {
  const cause = (err as { cause?: unknown })?.cause ?? err;
  const c = cause as { number?: unknown; message?: unknown; originalError?: { message?: unknown } };
  const raw = typeof c?.message === 'string' ? c.message : typeof c?.originalError?.message === 'string' ? c.originalError.message : '';
  const out: { sqlNumber?: number; sqlMessage?: string } = {};
  if (typeof c?.number === 'number') out.sqlNumber = c.number;
  if (raw) out.sqlMessage = raw.replace(/'[^']*'/g, "'…'").slice(0, 200);
  return out;
}

function effectiveAccount(userId: string | null, lastUserId: string | null): string | null {
  if (userId && userId.trim().toUpperCase() !== 'SYSTEM') return userId;
  return lastUserId ?? userId;
}

export function createEndpointAuditService({
  source,
  bulkUploadMbPerDay = DEFAULT_BULK_UPLOAD_MB_PER_DAY,
  licenseCacheMs = 15 * 60_000,
  licenseCooldownMs = 60_000,
  now = Date.now,
  log,
}: {
  source: SmartItAuditSource | null;
  bulkUploadMbPerDay?: number;
  licenseCacheMs?: number;
  licenseCooldownMs?: number;
  now?: () => number;
  log?: { warn(obj: unknown, msg: string): void };
}): EndpointAuditService {
  let licCache: { at: number; data: SmartItLicenseSnapshot } | null = null;
  let licLoading: Promise<{ at: number; data: SmartItLicenseSnapshot }> | null = null;

  const needSource = (): SmartItAuditSource => {
    if (!source) throw new AppError(503, 'NETOPS_SMARTIT_DISABLED', 'SmartIT 未啟用(主機尚未設定 SmartIT 資料庫連線)');
    return source;
  };

  const wrap = async <T>(fn: (s: SmartItAuditSource) => Promise<T>): Promise<T> => {
    const s = needSource();
    try {
      return await fn(s);
    } catch (err) {
      if (err instanceof AppError) throw err;
      const reason = err instanceof SmartItDbError ? err.reason : 'unexpected';
      log?.warn({ reason, ...sqlErrorDetail(err) }, 'SmartIT 端點稽核查詢失敗');
      throw new AppError(424, 'NETOPS_SMARTIT_UNAVAILABLE', err instanceof SmartItDbError ? err.message : 'SmartIT 資料讀取失敗');
    }
  };

  const resolvePerson = (byId: ReturnType<typeof indexPeople>['byId'], userId: string | null, lastUserId: string | null): AuditPerson => {
    const account = effectiveAccount(userId, lastUserId);
    const p = byId.get(normAccount(account));
    return {
      account,
      employeeId: p?.employeeId ?? null,
      name: p?.name ?? null,
      department: p?.deptName ?? null,
    };
  };

  async function getLicenseSnapshot(forceRefresh = false): Promise<{ at: number; data: SmartItLicenseSnapshot }> {
    const t = now();
    if (forceRefresh && licCache && licenseCooldownMs > 0 && t - licCache.at < licenseCooldownMs) {
      const waitSec = Math.max(1, Math.ceil((licenseCooldownMs - (t - licCache.at)) / 1000));
      throw new AppError(429, 'NETOPS_ENDPOINT_TOO_SOON', `授權快照剛重新整理過，請於 ${waitSec} 秒後再試`, { retryAfter: waitSec });
    }
    if (!forceRefresh && licCache && t - licCache.at < licenseCacheMs) return licCache;
    if (licLoading) return licLoading;
    licLoading = wrap(async (s) => {
      const data = await s.licenseSnapshot();
      licCache = { at: now(), data };
      return licCache;
    }).finally(() => {
      licLoading = null;
    });
    return licLoading;
  }

  return {
    async usb(q) {
      const range = resolveAuditRange(q, now());
      const changeType = q.changeType && (USB_CHANGE_TYPES as readonly string[]).includes(q.changeType) ? q.changeType : '';
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      const r = await wrap((s) => s.usb({ range, changeType, q: q.q ?? '', page, pageSize }));
      const { byId } = indexPeople(r.people);
      return {
        from: range.from,
        to: range.to,
        includeHistory: range.includeHistory,
        cards: r.cards,
        items: r.rows.map((row) => ({
          time: formatAuditDateTime(row.auditDate, row.auditTime),
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          user: resolvePerson(byId, row.userId, row.lastUserId),
          changeType: row.changeType,
          deviceName: row.deviceName,
          volSerial: row.volSerial,
          usbPolicy: mapUsbPolicy(row.denyExternal),
        })),
        total: r.total,
        page,
        pageSize,
        topComputers: r.topComputers,
        topUsers: r.topUsers.map((u) => {
          const p = byId.get(normAccount(u.userId));
          return { account: u.userId, name: p?.name ?? null, department: p?.deptName ?? null, count: u.count };
        }),
      };
    },

    async usbExport(q) {
      const range = resolveAuditRange(q, now());
      const changeType = q.changeType && (USB_CHANGE_TYPES as readonly string[]).includes(q.changeType) ? q.changeType : '';
      const r = await wrap((s) => s.usb({ range, changeType, q: q.q ?? '', page: 1, pageSize: 100, forExport: true }));
      if (r.rows.length > MAX_AUDIT_EXPORT_ROWS) {
        throw new AppError(
          422,
          'NETOPS_EXPORT_TOO_LARGE',
          `符合條件的紀錄超過 ${MAX_AUDIT_EXPORT_ROWS.toLocaleString('en-US')} 筆匯出上限，請縮小查詢期間或加上篩選條件後再匯出`,
        );
      }
      const { byId } = indexPeople(r.people);
      return {
        from: range.from,
        to: range.to,
        items: r.rows.map((row) => ({
          time: formatAuditDateTime(row.auditDate, row.auditTime),
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          user: resolvePerson(byId, row.userId, row.lastUserId),
          changeType: row.changeType,
          deviceName: row.deviceName,
          volSerial: row.volSerial,
          usbPolicy: mapUsbPolicy(row.denyExternal),
        })),
      };
    },

    async softwareChanges(q) {
      const range = resolveAuditRange(q, now());
      const changeType = q.changeType && (SOFTWARE_CHANGE_TYPES as readonly string[]).includes(q.changeType) ? q.changeType : '';
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      const r = await wrap((s) => s.softwareChanges({ range, changeType, q: q.q ?? '', page, pageSize }));
      const { byId } = indexPeople(r.people);

      // 軟體名稱去尾端「(版本)」後彙總 Top 20
      const merged = new Map<string, number>();
      for (const t of r.topInstalledRaw) {
        const base = normalizeSoftwareBaseName(t.softwareName);
        merged.set(base, (merged.get(base) ?? 0) + t.count);
      }
      const topInstalled = [...merged.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 20);

      return {
        from: range.from,
        to: range.to,
        includeHistory: range.includeHistory,
        cards: r.cards,
        items: r.rows.map((row) => ({
          time: formatAuditDateTime(row.changeDate, row.changeTime),
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          user: resolvePerson(byId, row.userId, row.lastUserId),
          action: row.changeType === 'SOFTWARE_CHANGE_TYPE_REMOVE' ? 'remove' : 'add',
          changeType: row.changeType,
          softwareName: row.softwareName ?? '(未命名軟體)',
          publisher: row.publisher,
        })),
        total: r.total,
        page,
        pageSize,
        topInstalled,
      };
    },

    async softwareChangesExport(q) {
      const range = resolveAuditRange(q, now());
      const changeType = q.changeType && (SOFTWARE_CHANGE_TYPES as readonly string[]).includes(q.changeType) ? q.changeType : '';
      const r = await wrap((s) => s.softwareChanges({ range, changeType, q: q.q ?? '', page: 1, pageSize: 100, forExport: true }));
      if (r.rows.length > MAX_AUDIT_EXPORT_ROWS) {
        throw new AppError(
          422,
          'NETOPS_EXPORT_TOO_LARGE',
          `符合條件的紀錄超過 ${MAX_AUDIT_EXPORT_ROWS.toLocaleString('en-US')} 筆匯出上限，請縮小查詢期間或加上篩選條件後再匯出`,
        );
      }
      const { byId } = indexPeople(r.people);
      return {
        from: range.from,
        to: range.to,
        items: r.rows.map((row) => ({
          time: formatAuditDateTime(row.changeDate, row.changeTime),
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          user: resolvePerson(byId, row.userId, row.lastUserId),
          action: row.changeType === 'SOFTWARE_CHANGE_TYPE_REMOVE' ? 'remove' : 'add',
          changeType: row.changeType,
          softwareName: row.softwareName ?? '(未命名軟體)',
          publisher: row.publisher,
        })),
      };
    },

    async uploads(q) {
      const range = resolveAuditRange(q, now());
      const sort = q.sort === 'count' ? 'count' : 'bytes';
      const bulkBytes = bulkUploadMbPerDay * 1024 * 1024;
      const r = await wrap((s) => s.uploads({ range }));
      const { byId } = indexPeople(r.people);

      let totalCount = 0;
      let totalBytes = 0;
      const dailyMap = new Map<string, UploadDailyPoint>();
      const channelMap = new Map<string, { source: 'im' | 'web'; channel: string; count: number; bytes: number }>();
      const userMap = new Map<
        string,
        { account: string; count: number; bytes: number; imCount: number; webCount: number; byDay: Map<string, number> }
      >();
      const pcMap = new Map<
        string,
        { serial: string; computerName: string; count: number; bytes: number; imCount: number; webCount: number; byDay: Map<string, number> }
      >();

      for (const row of r.rows) {
        const day = formatYmd8(row.day) ?? row.day;
        const cnt = Math.max(0, row.count);
        const bytes = Math.max(0, row.bytes);
        totalCount += cnt;
        totalBytes += bytes;

        const d = dailyMap.get(day) ?? { day, imCount: 0, imBytes: 0, webCount: 0, webBytes: 0, totalCount: 0, totalBytes: 0 };
        if (row.source === 'im') {
          d.imCount += cnt;
          d.imBytes += bytes;
        } else {
          d.webCount += cnt;
          d.webBytes += bytes;
        }
        d.totalCount += cnt;
        d.totalBytes += bytes;
        dailyMap.set(day, d);

        const chKey = `${row.source}|${row.channel}`;
        const ch = channelMap.get(chKey) ?? { source: row.source, channel: row.channel, count: 0, bytes: 0 };
        ch.count += cnt;
        ch.bytes += bytes;
        channelMap.set(chKey, ch);

        const eff = effectiveAccount(row.userId, row.lastUserId) ?? '(未知)';
        const uKey = normAccount(eff) || '(未知)';
        const u = userMap.get(uKey) ?? { account: eff, count: 0, bytes: 0, imCount: 0, webCount: 0, byDay: new Map() };
        u.count += cnt;
        u.bytes += bytes;
        if (row.source === 'im') u.imCount += cnt;
        else u.webCount += cnt;
        u.byDay.set(day, (u.byDay.get(day) ?? 0) + bytes);
        userMap.set(uKey, u);

        const pcKey = row.serial || row.computerName || '(未知電腦)';
        const pc = pcMap.get(pcKey) ?? {
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          count: 0,
          bytes: 0,
          imCount: 0,
          webCount: 0,
          byDay: new Map(),
        };
        pc.count += cnt;
        pc.bytes += bytes;
        if (row.source === 'im') pc.imCount += cnt;
        else pc.webCount += cnt;
        pc.byDay.set(day, (pc.byDay.get(day) ?? 0) + bytes);
        pcMap.set(pcKey, pc);
      }

      const dayStats = (byDay: Map<string, number>) => {
        let maxDayBytes = 0;
        let maxDay: string | null = null;
        let bulkDays = 0;
        for (const [d, b] of byDay) {
          if (b >= bulkBytes) bulkDays++;
          if (b > maxDayBytes) {
            maxDayBytes = b;
            maxDay = d;
          }
        }
        return { maxDayBytes, maxDay, bulkDays, isBulk: bulkDays > 0 };
      };

      const cmpRank = (a: { bytes: number; count: number }, b: { bytes: number; count: number }) =>
        sort === 'count' ? b.count - a.count || b.bytes - a.bytes : b.bytes - a.bytes || b.count - a.count;

      const allUsers: UploadRankUser[] = [...userMap.values()]
        .map((u) => {
          const p = byId.get(normAccount(u.account));
          return {
            account: u.account,
            name: p?.name ?? null,
            department: p?.deptName ?? null,
            count: u.count,
            bytes: u.bytes,
            imCount: u.imCount,
            webCount: u.webCount,
            ...dayStats(u.byDay),
          };
        })
        .sort(cmpRank);

      const topComputers: UploadRankComputer[] = [...pcMap.values()]
        .map((pc) => ({
          serial: pc.serial,
          computerName: pc.computerName,
          count: pc.count,
          bytes: pc.bytes,
          imCount: pc.imCount,
          webCount: pc.webCount,
          ...dayStats(pc.byDay),
        }))
        .sort(cmpRank)
        .slice(0, 50);

      return {
        from: range.from,
        to: range.to,
        includeHistory: range.includeHistory,
        bulkThresholdMb: bulkUploadMbPerDay,
        cards: {
          totalCount,
          totalBytes,
          userCount: allUsers.filter((u) => u.account !== '(未知)').length,
          bulkUserCount: allUsers.filter((u) => u.isBulk).length,
        },
        dailyTrend: [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
        channels: [...channelMap.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count),
        topUsers: allUsers.slice(0, 50),
        topComputers,
      };
    },

    async licenses(q) {
      const snap = await getLicenseSnapshot(Boolean(q.refresh));
      const kw = String(q.q ?? '').trim().toLowerCase();
      const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);

      const authorized: AuthorizedSoftwareItem[] = snap.data.authorized
        .filter((x) => !kw || x.name.toLowerCase().includes(kw) || String(x.authorizeType ?? '').toLowerCase().includes(kw))
        .map((x) => ({
          key: x.key,
          name: x.name,
          authorizeType: x.authorizeType,
          installedPcs: x.installedPcs,
          assignedLicenses: x.assignedLicenses,
          licenseCount: x.licenseCount,
          licenseUnmaintained: x.licenseCount === null || x.licenseCount <= 0,
          overused: isLicenseOverused(x.installedPcs, x.licenseCount),
        }));

      const filteredUncat = snap.data.uncategorized.filter(
        (x) => !kw || x.softwareName.toLowerCase().includes(kw) || String(x.publisher ?? '').toLowerCase().includes(kw),
      );
      return {
        generatedAt: new Date(snap.at).toISOString(),
        authorized,
        uncategorized: {
          items: filteredUncat.slice((page - 1) * pageSize, page * pageSize),
          total: filteredUncat.length,
          page,
          pageSize,
        },
      };
    },

    async softwareComputers({ kind, key }) {
      const cleanKey = key.trim();
      if (!cleanKey) throw new AppError(400, 'VALIDATION_FAILED', '缺少軟體識別鍵');
      const r = await wrap((s) => s.softwareComputers({ kind, key: cleanKey }));
      const { byId } = indexPeople(r.people);
      return {
        items: r.rows.map((row) => ({
          serial: row.serial,
          computerName: row.computerName ?? '(未知電腦)',
          ip: row.ip,
          user: resolvePerson(byId, row.userId, row.lastUserId),
          softwareName: row.softwareName,
          version: row.version,
          installDate: formatYmd8(row.installDate) ?? row.installDate,
        })),
      };
    },
  };
}
