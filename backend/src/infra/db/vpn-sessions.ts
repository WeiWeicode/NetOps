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

const fmtDay = (v: Date | string) => (typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10));
const toIso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
/** 欄位長度(同 schema.ts);PA 原值超過時截斷 */
const cut = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);

export function createVpnSessionDbStore(client: NetOpsDbClient): VpnSessionStore {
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
  };
}
