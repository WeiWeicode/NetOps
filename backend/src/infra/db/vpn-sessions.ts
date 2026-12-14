/**
 * VPN 連線紀錄資料庫存取層(VP-2;docs/VPN-REPORT-PLAN.md §4 選項 A ②;表定義 schema.ts vpnSession / vpnSessionDay)。
 * 所有對 netops.vpn_session / vpn_session_day 的 SQL 集中於此,只用 SQL Server 2012 語法、參數化查詢。
 */
import sql from 'mssql';
import type { NetOpsDbClient } from './client.js';

/* 連線紀錄的型別放在 infra(配對在 modules/vpn/core/pairing.ts;modules 依賴 infra,不反向) */
export type EndReason = 'logout' | 'expired' | 'relogin' | 'unknown' | 'open';

export interface VpnSession {
  account: string;
  accountRaw: string;
  machine: string;
  loginAt: number;
  /** unknown、open 為 null */
  logoutAt: number | null;
  /** 秒;unknown、open 為 null */
  durationSec: number | null;
  endReason: EndReason;
  publicIp: string;
  privateIp: string;
  region: string;
  clientVer: string;
  os: string;
}

export type VpnDayStatus = 'final' | 'partial' | 'failed' | 'nodata';

export interface VpnDayRow {
  day: string;
  status: VpnDayStatus;
  sessionCount: number;
  openCount: number;
  pairVersion: number;
  error: string | null;
  computedAt: string;
}

export interface VpnSessionStore {
  /** 同一交易:刪除該天(login_day)的連線紀錄 → 寫入 → 更新日結狀態(冪等) */
  replaceDay(day: string, sessions: readonly VpnSession[], status: 'final' | 'partial', pairVersion: number, computedAt: Date): Promise<void>;
  /** 只更新日結狀態(failed / nodata);不動已寫入的連線紀錄 */
  recordDay(day: string, status: 'failed' | 'nodata', pairVersion: number, error: string, computedAt: Date): Promise<void>;
  /** 期間內的日結狀態 */
  readDays(fromDay: string, toDay: string): Promise<VpnDayRow[]>;
  /** 刪除 login_day 早於 beforeDay 的連線紀錄與日結狀態(保留年限,Q2);回傳刪除的連線筆數 */
  purgeBefore(beforeDay: string): Promise<number>;
}

/** VP-3 查詢回傳的連線紀錄(含 loginDay;不暴露 vpn_session.id,因 partial 重算 id 會變) */
export interface VpnSessionRow extends VpnSession {
  loginDay: string;
}

export type VpnSessionSort = 'loginAt:desc' | 'loginAt:asc' | 'durationSec:desc' | 'durationSec:asc' | 'account:asc' | 'account:desc';

export interface VpnSessionRangeFilter {
  fromDay: string;
  toDay: string;
  /** true 時多讀 fromDay 前一天(跨日連線在 fromDay 的在線秒數與同時在線才不會漏) */
  includePrevDay?: boolean;
  /** 讀取筆數上限(SQL TOP,防止極大量資料撐爆記憶體;V3-M3) */
  maxRows?: number;
  account?: string;
  accounts?: readonly string[];
  machine?: string;
  region?: string;
  endReason?: EndReason;
}

export interface VpnSessionPageFilter extends VpnSessionRangeFilter {
  page: number;
  pageSize: number;
  sort?: VpnSessionSort;
}

/** M4:單次 SQL IN 參數上限(遠低於 SQL Server 2100 參數上限);超過此數量由 store 分批查詢再合併,絕不靜默截斷 */
export const VPN_ACCOUNTS_BATCH_SIZE = 500;

export interface AccountLastLoginRow {
  account: string;
  accountRaw: string;
  lastLoginAt: number;
}

/** 將帳號清單去重正規化為大寫後切分為每批 <= batchSize */
export function chunkAccounts(accounts: readonly string[], batchSize = VPN_ACCOUNTS_BATCH_SIZE): string[][] {
  const uniq = [...new Set(accounts.map((a) => a.trim().toUpperCase()).filter(Boolean))];
  const out: string[][] = [];
  for (let i = 0; i < uniq.length; i += batchSize) {
    out.push(uniq.slice(i, i + batchSize));
  }
  return out;
}

/** VP-3 / VP-5 擴充查詢介面(createVpnSessionDbStore 一併實作;不影響 VP-2 既有測試假物件) */
export interface VpnSessionQueryStore extends VpnSessionStore {
  readSessions(filter: VpnSessionRangeFilter): Promise<VpnSessionRow[]>;
  querySessionsPage(filter: VpnSessionPageFilter): Promise<{ items: VpnSessionRow[]; total: number }>;
  /** V3-M3:依 offset / limit 切片查詢(供含今天的混合分頁使用,不把整段歷史讀進記憶體) */
  querySessionsSlice?(
    filter: VpnSessionRangeFilter & { sort?: VpnSessionSort },
    offset: number,
    limit: number,
  ): Promise<{ items: VpnSessionRow[]; total: number }>;
  /** VP-5:計算期間內去重使用人數(排除 unknown),供管理報告 R9 與 VPN 頁一致 */
  countDistinctUsers?(fromDay: string, toDay: string): Promise<number>;
  /** AO-4:查詢各帳號自 fromDay(可選至 toDay)的最後成功 VPN 登入時間(ms),排除 unknown */
  readAccountLastLogin?(fromDay: string, toDay?: string): Promise<Map<string, number>>;
  /** AO-4 M3:查詢各 (account, accountRaw) 自 fromDay 的最後成功 VPN 登入時間(保留 NetBIOS 網域前綴避免跨網域同名帳號混算) */
  readAccountLastLoginRows?(fromDay: string, toDay?: string): Promise<AccountLastLoginRow[]>;
  /** AO-4:查詢 vpn_session_day 最早有資料(final / partial)的日期 YYYY-MM-DD,用來判斷歷史是否滿 90 天 */
  readEarliestDay?(): Promise<string | null>;
}

const fmtDay = (v: Date | string) => (typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10));
const toIso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const toMs = (v: Date | string) => (v instanceof Date ? v.getTime() : Date.parse(v));
/** 欄位長度(同 schema.ts);PA 原值超過時截斷 */
const cut = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);
/** SQL LIKE 跳脫(SQL Server 支援 ESCAPE '\') */
const likeContains = (v: string) => `%${v.replace(/[\\%_[]/g, (ch) => `\\${ch}`)}%`;

const SORT_SQL: Record<VpnSessionSort, string> = {
  'loginAt:desc': 'login_at DESC, account ASC, machine ASC',
  'loginAt:asc': 'login_at ASC, account ASC, machine ASC',
  'durationSec:desc': 'CASE WHEN duration_sec IS NULL THEN 1 ELSE 0 END ASC, duration_sec DESC, login_at DESC',
  'durationSec:asc': 'CASE WHEN duration_sec IS NULL THEN 1 ELSE 0 END ASC, duration_sec ASC, login_at DESC',
  'account:asc': 'account ASC, login_at DESC',
  'account:desc': 'account DESC, login_at DESC',
};

interface DbSessionRecord {
  login_day: Date | string;
  account: string;
  account_raw: string;
  machine: string;
  login_at: Date | string;
  logout_at: Date | string | null;
  duration_sec: number | null;
  end_reason: string;
  public_ip: string;
  private_ip: string;
  region: string;
  client_ver: string;
  os: string;
}

const mapSessionRow = (r: DbSessionRecord): VpnSessionRow => ({
  loginDay: fmtDay(r.login_day),
  account: r.account ?? '',
  accountRaw: r.account_raw ?? '',
  machine: r.machine ?? '',
  loginAt: toMs(r.login_at),
  logoutAt: r.logout_at === null || r.logout_at === undefined ? null : toMs(r.logout_at),
  durationSec: r.duration_sec === null || r.duration_sec === undefined ? null : Number(r.duration_sec),
  endReason: r.end_reason as EndReason,
  publicIp: r.public_ip ?? '',
  privateIp: r.private_ip ?? '',
  region: r.region ?? '',
  clientVer: r.client_ver ?? '',
  os: r.os ?? '',
});

function buildWhere(req: sql.Request, f: VpnSessionRangeFilter): string {
  const conds: string[] = [];
  if (f.includePrevDay) {
    req.input('from', sql.Date, f.fromDay);
    conds.push('login_day >= DATEADD(day, -1, @from)');
  } else {
    req.input('from', sql.Date, f.fromDay);
    conds.push('login_day >= @from');
  }
  req.input('to', sql.Date, f.toDay);
  conds.push('login_day <= @to');

  if (f.account) {
    req.input('accLike', sql.NVarChar(260), likeContains(cut(f.account.trim(), 256)));
    conds.push("(account LIKE @accLike ESCAPE '\\' OR account_raw LIKE @accLike ESCAPE '\\')");
  }
  if (f.accounts !== undefined) {
    if (f.accounts.length === 0) {
      conds.push('1 = 0');
    } else {
      if (f.accounts.length > VPN_ACCOUNTS_BATCH_SIZE) {
        throw new Error(`accounts 單批不可超過 ${VPN_ACCOUNTS_BATCH_SIZE} 筆(實際 ${f.accounts.length}),請使用分批查詢`);
      }
      const names = f.accounts.map((acc, i) => {
        const k = `acc_${i}`;
        req.input(k, sql.NVarChar(256), cut(acc.trim().toUpperCase(), 256));
        return `@${k}`;
      });
      conds.push(`account IN (${names.join(', ')})`);
    }
  }
  if (f.machine) {
    req.input('machLike', sql.NVarChar(260), likeContains(cut(f.machine.trim(), 256)));
    conds.push("machine LIKE @machLike ESCAPE '\\'");
  }
  if (f.region) {
    req.input('region', sql.NVarChar(64), cut(f.region.trim(), 64));
    conds.push('region = @region');
  }
  if (f.endReason) {
    req.input('endReason', sql.VarChar(10), f.endReason);
    conds.push('end_reason = @endReason');
  }
  return conds.join(' AND ');
}

function sortMergedSessions(rows: VpnSessionRow[], sort: VpnSessionSort): VpnSessionRow[] {
  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return rows.sort((a, b) => {
    switch (sort) {
      case 'loginAt:asc':
        return a.loginAt - b.loginAt || cmpStr(a.account, b.account) || cmpStr(a.machine, b.machine);
      case 'durationSec:desc': {
        if (a.durationSec === null && b.durationSec === null) return b.loginAt - a.loginAt;
        if (a.durationSec === null) return 1;
        if (b.durationSec === null) return -1;
        return b.durationSec - a.durationSec || b.loginAt - a.loginAt;
      }
      case 'durationSec:asc': {
        if (a.durationSec === null && b.durationSec === null) return b.loginAt - a.loginAt;
        if (a.durationSec === null) return 1;
        if (b.durationSec === null) return -1;
        return a.durationSec - b.durationSec || b.loginAt - a.loginAt;
      }
      case 'account:asc':
        return cmpStr(a.account, b.account) || b.loginAt - a.loginAt;
      case 'account:desc':
        return cmpStr(b.account, a.account) || b.loginAt - a.loginAt;
      case 'loginAt:desc':
      default:
        return b.loginAt - a.loginAt || cmpStr(a.account, b.account) || cmpStr(a.machine, b.machine);
    }
  });
}

export function createVpnSessionDbStore(client: NetOpsDbClient): VpnSessionQueryStore {
  async function runTx<T>(fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
    return client.withDb(async (_db, pool) => {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const res = await fn(tx);
        await tx.commit();
        return res;
      } catch (err) {
        try {
          await tx.rollback();
        } catch {
          // 忽略已關閉交易的 rollback 錯誤
        }
        throw err;
      }
    });
  }

  async function upsertDay(
    req: sql.Request,
    v: { day: string; status: VpnDayStatus; sessions: number | null; open: number | null; ver: number; error: string | null; at: Date },
  ) {
    req.input('day', sql.Date, v.day);
    req.input('status', sql.VarChar(10), v.status);
    req.input('sessions', sql.Int, v.sessions);
    req.input('open', sql.Int, v.open);
    req.input('ver', sql.SmallInt, v.ver);
    req.input('error', sql.NVarChar(500), v.error ? cut(v.error, 500) : null);
    req.input('at', sql.DateTime2(3), v.at);
    // failed / nodata 不改既有筆數(@sessions 為 NULL 時保留原值)
    await req.query(`
      UPDATE netops.vpn_session_day
         SET status = @status, session_count = ISNULL(@sessions, session_count), open_count = ISNULL(@open, open_count),
             pair_version = @ver, error = @error, computed_at = @at
       WHERE day = @day;
      IF @@ROWCOUNT = 0
        INSERT INTO netops.vpn_session_day (day, status, session_count, open_count, pair_version, error, computed_at)
        VALUES (@day, @status, ISNULL(@sessions, 0), ISNULL(@open, 0), @ver, @error, @at);
    `);
  }

  return {
    async replaceDay(day, sessions, status, pairVersion, computedAt) {
      await runTx(async (tx) => {
        const del = new sql.Request(tx);
        del.input('day', sql.Date, day);
        await del.query('DELETE FROM netops.vpn_session WHERE login_day = @day');
        for (const s of sessions) {
          const ins = new sql.Request(tx);
          ins.input('day', sql.Date, day);
          ins.input('account', sql.NVarChar(256), cut(s.account, 256));
          ins.input('accountRaw', sql.NVarChar(256), cut(s.accountRaw, 256));
          ins.input('machine', sql.NVarChar(256), cut(s.machine, 256));
          ins.input('loginAt', sql.DateTime2(3), new Date(s.loginAt));
          ins.input('logoutAt', sql.DateTime2(3), s.logoutAt === null ? null : new Date(s.logoutAt));
          ins.input('dur', sql.Int, s.durationSec);
          ins.input('reason', sql.VarChar(10), s.endReason);
          ins.input('pub', sql.VarChar(45), cut(s.publicIp, 45));
          ins.input('priv', sql.VarChar(45), cut(s.privateIp, 45));
          ins.input('region', sql.NVarChar(64), cut(s.region, 64));
          ins.input('cver', sql.NVarChar(64), cut(s.clientVer, 64));
          ins.input('os', sql.NVarChar(64), cut(s.os, 64));
          ins.input('at', sql.DateTime2(3), computedAt);
          await ins.query(
            `INSERT INTO netops.vpn_session (login_day, account, account_raw, machine, login_at, logout_at, duration_sec, end_reason,
                                             public_ip, private_ip, region, client_ver, os, computed_at)
             VALUES (@day, @account, @accountRaw, @machine, @loginAt, @logoutAt, @dur, @reason, @pub, @priv, @region, @cver, @os, @at)`,
          );
        }
        const open = sessions.filter((s) => s.endReason === 'open').length;
        await upsertDay(new sql.Request(tx), { day, status, sessions: sessions.length, open, ver: pairVersion, error: null, at: computedAt });
      });
    },

    async recordDay(day, status, pairVersion, error, computedAt) {
      await client.withDb(async (_db, pool) => {
        await upsertDay(pool.request(), { day, status, sessions: null, open: null, ver: pairVersion, error, at: computedAt });
      });
    },

    async readDays(fromDay, toDay) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        req.input('to', sql.Date, toDay);
        const res = await req.query<{ day: Date | string; status: string; session_count: number; open_count: number; pair_version: number; error: string | null; computed_at: Date | string }>(
          `SELECT day, status, session_count, open_count, pair_version, error, computed_at
             FROM netops.vpn_session_day WHERE day >= @from AND day <= @to ORDER BY day`,
        );
        return res.recordset.map((r) => ({
          day: fmtDay(r.day),
          status: r.status as VpnDayStatus,
          sessionCount: Number(r.session_count),
          openCount: Number(r.open_count),
          pairVersion: Number(r.pair_version),
          error: r.error,
          computedAt: toIso(r.computed_at),
        }));
      });
    },

    async purgeBefore(beforeDay) {
      return runTx(async (tx) => {
        const a = new sql.Request(tx);
        a.input('before', sql.Date, beforeDay);
        const r = await a.query('DELETE FROM netops.vpn_session WHERE login_day < @before');
        const b = new sql.Request(tx);
        b.input('before', sql.Date, beforeDay);
        await b.query('DELETE FROM netops.vpn_session_day WHERE day < @before');
        return r.rowsAffected.reduce((x, y) => x + y, 0);
      });
    },

    async readSessions(filter) {
      return client.withDb(async (_db, pool) => {
        const chunks = filter.accounts !== undefined ? chunkAccounts(filter.accounts) : null;
        if (chunks && chunks.length === 0) return [];
        const queryOne = async (subFilter: VpnSessionRangeFilter): Promise<VpnSessionRow[]> => {
          const req = pool.request();
          const where = buildWhere(req, subFilter);
          const topClause =
            subFilter.maxRows !== undefined && Number.isInteger(subFilter.maxRows) && subFilter.maxRows > 0
              ? (req.input('maxRows', sql.Int, subFilter.maxRows), 'TOP (@maxRows) ')
              : '';
          const res = await req.query<DbSessionRecord>(
            `SELECT ${topClause}login_day, account, account_raw, machine, login_at, logout_at, duration_sec, end_reason,
                    public_ip, private_ip, region, client_ver, os
               FROM netops.vpn_session
              WHERE ${where}
              ORDER BY login_at ASC, account ASC, machine ASC`,
          );
          return res.recordset.map(mapSessionRow);
        };

        if (!chunks || chunks.length === 1) {
          return queryOne(chunks ? { ...filter, accounts: chunks[0] } : filter);
        }

        // M4:超過 500 人時分批查詢再合併排序,不靜默截斷
        const merged: VpnSessionRow[] = [];
        for (const chunk of chunks) {
          const rows = await queryOne({ ...filter, accounts: chunk });
          merged.push(...rows);
        }
        sortMergedSessions(merged, 'loginAt:asc');
        if (filter.maxRows !== undefined && Number.isInteger(filter.maxRows) && filter.maxRows > 0) {
          return merged.slice(0, filter.maxRows);
        }
        return merged;
      });
    },

    async querySessionsSlice(filter, offset, limit) {
      return client.withDb(async (_db, pool) => {
        const safeOffset = Math.max(0, Math.trunc(offset));
        const safeLimit = Math.max(0, Math.trunc(limit));
        const sort = filter.sort ?? 'loginAt:desc';
        const orderBy = SORT_SQL[sort] ?? SORT_SQL['loginAt:desc'];

        const chunks = filter.accounts !== undefined ? chunkAccounts(filter.accounts) : null;
        if (chunks && chunks.length === 0) return { items: [], total: 0 };

        if (!chunks || chunks.length === 1) {
          const singleFilter = chunks ? { ...filter, accounts: chunks[0] } : filter;
          const countReq = pool.request();
          const whereCount = buildWhere(countReq, singleFilter);
          const countRes = await countReq.query<{ total: number }>(
            `SELECT COUNT(*) AS total FROM netops.vpn_session WHERE ${whereCount}`,
          );
          const total = Number(countRes.recordset[0]?.total ?? 0);
          if (total === 0 || safeLimit === 0 || safeOffset >= total) return { items: [], total };

          const pageReq = pool.request();
          const wherePage = buildWhere(pageReq, singleFilter);
          pageReq.input('offset', sql.Int, safeOffset);
          pageReq.input('limit', sql.Int, safeLimit);
          const rowsRes = await pageReq.query<DbSessionRecord>(
            `SELECT login_day, account, account_raw, machine, login_at, logout_at, duration_sec, end_reason,
                    public_ip, private_ip, region, client_ver, os
               FROM netops.vpn_session
              WHERE ${wherePage}
              ORDER BY ${orderBy}
             OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`,
          );
          return { items: rowsRes.recordset.map(mapSessionRow), total };
        }

        // M4:超過 500 人時分批統計總數(各批帳號互斥,加總為精確 total),再各自取前 offset+limit 筆合併排序切片
        const batchCounts: { chunk: string[]; count: number }[] = [];
        let total = 0;
        for (const chunk of chunks) {
          const countReq = pool.request();
          const whereCount = buildWhere(countReq, { ...filter, accounts: chunk });
          const countRes = await countReq.query<{ total: number }>(
            `SELECT COUNT(*) AS total FROM netops.vpn_session WHERE ${whereCount}`,
          );
          const cnt = Number(countRes.recordset[0]?.total ?? 0);
          batchCounts.push({ chunk, count: cnt });
          total += cnt;
        }
        if (total === 0 || safeLimit === 0 || safeOffset >= total) return { items: [], total };

        const need = safeOffset + safeLimit;
        const merged: VpnSessionRow[] = [];
        for (const { chunk, count } of batchCounts) {
          if (count === 0) continue;
          const pageReq = pool.request();
          const wherePage = buildWhere(pageReq, { ...filter, accounts: chunk });
          pageReq.input('offset', sql.Int, 0);
          pageReq.input('limit', sql.Int, Math.min(count, need));
          const rowsRes = await pageReq.query<DbSessionRecord>(
            `SELECT login_day, account, account_raw, machine, login_at, logout_at, duration_sec, end_reason,
                    public_ip, private_ip, region, client_ver, os
               FROM netops.vpn_session
              WHERE ${wherePage}
              ORDER BY ${orderBy}
             OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`,
          );
          merged.push(...rowsRes.recordset.map(mapSessionRow));
        }
        sortMergedSessions(merged, sort);
        return { items: merged.slice(safeOffset, safeOffset + safeLimit), total };
      });
    },

    async querySessionsPage(filter) {
      const page = Math.max(1, Math.trunc(filter.page));
      const pageSize = Math.min(100, Math.max(1, Math.trunc(filter.pageSize)));
      return this.querySessionsSlice!(filter, (page - 1) * pageSize, pageSize);
    },

    async countDistinctUsers(fromDay, toDay) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        req.input('to', sql.Date, toDay);
        const res = await req.query<{ cnt: number }>(
          `SELECT COUNT(DISTINCT account) AS cnt
             FROM netops.vpn_session
            WHERE login_day >= @from AND login_day <= @to AND end_reason <> 'unknown'`,
        );
        return Number(res.recordset[0]?.cnt ?? 0);
      });
    },

    async readAccountLastLogin(fromDay, toDay) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        const toClause = toDay ? (req.input('to', sql.Date, toDay), ' AND login_day <= @to') : '';
        const res = await req.query<{ account: string; last_login_at: Date | string }>(
          `SELECT account, MAX(login_at) AS last_login_at
             FROM netops.vpn_session
            WHERE login_day >= @from${toClause} AND end_reason <> 'unknown'
            GROUP BY account`,
        );
        const out = new Map<string, number>();
        for (const r of res.recordset) {
          if (r.account) out.set(r.account.toUpperCase(), toMs(r.last_login_at));
        }
        return out;
      });
    },

    async readAccountLastLoginRows(fromDay, toDay) {
      return client.withDb(async (_db, pool) => {
        const req = pool.request();
        req.input('from', sql.Date, fromDay);
        const toClause = toDay ? (req.input('to', sql.Date, toDay), ' AND login_day <= @to') : '';
        const res = await req.query<{ account: string; account_raw: string; last_login_at: Date | string }>(
          `SELECT account, account_raw, MAX(login_at) AS last_login_at
             FROM netops.vpn_session
            WHERE login_day >= @from${toClause} AND end_reason <> 'unknown'
            GROUP BY account, account_raw`,
        );
        return res.recordset
          .filter((r) => Boolean(r.account))
          .map((r) => ({
            account: r.account.toUpperCase(),
            accountRaw: r.account_raw ?? '',
            lastLoginAt: toMs(r.last_login_at),
          }));
      });
    },

    async readEarliestDay() {
      return client.withDb(async (_db, pool) => {
        const res = await pool.request().query<{ earliest: Date | string | null }>(
          `SELECT MIN(day) AS earliest
             FROM netops.vpn_session_day
            WHERE status IN ('final', 'partial')`,
        );
        const v = res.recordset[0]?.earliest;
        return v ? fmtDay(v) : null;
      });
    },
  };
}
