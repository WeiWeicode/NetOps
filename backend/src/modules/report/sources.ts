/**
 * 每日統計與管理報告的資料來源擴充介面(RP-1;docs/INCIDENT-REPORT-PLAN.md §4.4、§4.7)。
 * PA 與 AD 直接重用既有的 HeatReader / AdChartReader 查詢,確保數字與既有儀表板同期間一致。
 */
import type { AdChartReader } from '../../infra/clickhouse/ad-charts.js';
import type { GpQueryReader } from '../../infra/clickhouse/gp-reader.js';
import type { HeatReader } from '../../infra/clickhouse/heat.js';
import type { DailyRollupPayload } from '../../infra/db/daily-metrics.js';
import type { VpnSessionQueryStore } from '../../infra/db/vpn-sessions.js';
import { compute15MinConcurrency, isCountedSession } from '../vpn/core/analytics.js';
import { splitByDay } from '../vpn/core/pairing.js';

export const ROLLUP_VERSION = 1;

/** P3:來源當天無原始資料(超過保留期或早於該來源最早資料),由排程記為 nodata 而非 failed */
export class RollupNoDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RollupNoDataError';
  }
}

export const PA_METRICS = {
  threatTotal: 'threat_total',
  sevCritical: 'sev_critical',
  sevHigh: 'sev_high',
  sevMedium: 'sev_medium',
  sevLow: 'sev_low',
  actionDeny: 'action_deny',
  actionAllow: 'action_allow',
} as const;

export const AD_METRICS = {
  authFail: 'auth_fail',
  lockout: 'lockout',
  privilegeChange: 'privilege_change',
  repeatLockoutAccounts: 'repeat_lockout_accounts',
} as const;

export const VPN_METRICS = {
  users: 'users',
  sessions: 'sessions',
  /** 存 0.01 小時整數(VPN_HOURS_SCALE = 100),配合 daily_metric.value BIGINT 保留小數 2 位精度 */
  hours: 'hours',
  peakConcurrent: 'peak_concurrent',
  fail: 'fail',
  failIps: 'fail_ips',
  foreignSuccess: 'foreign_success',
} as const;

export const VPN_HOURS_SCALE = 100;

export const TOP_DIMENSIONS = {
  threatName: 'threat_name',
  srcCountry: 'src_country',
  failCountry: 'fail_country',
  failIp: 'fail_ip',
} as const;

export interface ReportSource {
  code: string;
  label: string;
  /** 原始資料保留天數(企劃 §4.4、!230 M1):早於 today - (retentionDays - 1) 的日期不計算、不寫 0 */
  retentionDays?: number;
  rollupDay(day: string, signal?: AbortSignal): Promise<DailyRollupPayload>;
}

const TAIPEI_OFFSET_MS = 8 * 3_600_000;

/** 將 YYYY-MM-DD(台灣日期)轉成 ClickHouse 查詢用的 [fromMs, toMs) UTC 毫秒 */
export function taipeiDayBoundsMs(day: string): { fromMs: number; toMs: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`日期格式錯誤:${day}`);
  const startTaipeiMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  const fromMs = startTaipeiMs - TAIPEI_OFFSET_MS;
  return { fromMs, toMs: fromMs + 86_400_000 };
}

export function createPaReportSource(heatReader: HeatReader, retentionDays = 90): ReportSource {
  return {
    code: 'pa',
    label: '防火牆 PA-560',
    retentionDays,
    async rollupDay(day, signal) {
      const { fromMs, toMs } = taipeiDayBoundsMs(day);
      const rows = await heatReader.heatRows('1d', fromMs, toMs, signal);
      let sessions = 0;
      let deny = 0;
      let critical = 0;
      let high = 0;
      let medium = 0;
      let low = 0;
      for (const r of rows) {
        sessions += r.sessions;
        deny += r.deny;
        critical += r.critical;
        high += r.high;
        medium += r.medium;
        low += r.low;
      }
      const threatTotal = critical + high + medium + low;
      const allow = Math.max(0, sessions - deny);

      const [topNames, countries] = await Promise.all([
        heatReader.threatTopNames(fromMs, toMs, 50, signal),
        heatReader.threatCountries(fromMs, toMs, signal),
      ]);

      const sortedCountries = [...countries].sort((a, b) => b.count - a.count).slice(0, 50);

      return {
        metrics: {
          [PA_METRICS.threatTotal]: threatTotal,
          [PA_METRICS.sevCritical]: critical,
          [PA_METRICS.sevHigh]: high,
          [PA_METRICS.sevMedium]: medium,
          [PA_METRICS.sevLow]: low,
          [PA_METRICS.actionDeny]: deny,
          [PA_METRICS.actionAllow]: allow,
        },
        tops: {
          [TOP_DIMENSIONS.threatName]: topNames.map((t) => ({ name: t.name, value: t.count, extra: t.severity || null })),
          [TOP_DIMENSIONS.srcCountry]: sortedCountries.map((c) => ({
            name: c.country,
            value: c.count,
            extra: JSON.stringify({ critical: c.critical, high: c.high }),
          })),
        },
      };
    },
  };
}

export function createAdReportSource(adCharts: AdChartReader, retentionDays = 90): ReportSource {
  return {
    code: 'ad',
    label: 'AD 網域',
    retentionDays,
    async rollupDay(day, signal) {
      const { fromMs, toMs } = taipeiDayBoundsMs(day);
      // B6 / P3:AD 每日彙總(ad_heat_1d)的保留期可能比 ad_events 短,或該日早於 AD 最早資料;
      // 丟 RollupNoDataError 讓排程記為 nodata(不寫 0、不列入 failed、不重試)
      const earliest = await adCharts.heatEarliest('1d', signal);
      if (earliest === null || fromMs < earliest) {
        const since = earliest === null ? '尚無資料' : `最早 ${new Date(earliest + 8 * 3_600_000).toISOString().slice(0, 10)}`;
        throw new RollupNoDataError(`AD 每日彙總已超過資料保留期或尚未收到資料(${since}),${day} 不計算、不寫 0`);
      }
      const [rows, accounts] = await Promise.all([
        adCharts.heatRows('1d', fromMs, toMs, signal),
        adCharts.accountStats(fromMs, toMs, { includeMachine: false, limit: 500 }, signal),
      ]);
      let authFail = 0;
      let lockout = 0;
      let privilegeChange = 0;
      for (const r of rows) {
        authFail += r.fail;
        lockout += r.lockout;
        privilegeChange += r.priv;
      }
      // 企劃 §4.3 R6 / Q7:只計反覆鎖定帳號「數量」(單日鎖定 >= 2 次),絕不列帳號名稱
      const repeatLockoutAccounts = accounts.filter((a) => a.lockouts >= 2).length;

      return {
        metrics: {
          [AD_METRICS.authFail]: authFail,
          [AD_METRICS.lockout]: lockout,
          [AD_METRICS.privilegeChange]: privilegeChange,
          [AD_METRICS.repeatLockoutAccounts]: repeatLockoutAccounts,
        },
        tops: {},
      };
    },
  };
}

/**
 * VP-5:VPN 每日統計來源(docs/VPN-REPORT-PLAN.md §6):
 *   - 讀 SQL Server netops.vpn_session / vpn_session_day(日結 03:00 之後,每日統計 03:30 執行;該日定案 final 後由 onDayFinalized 再重算一次)
 *   - 讀 ClickHouse pa_globalprotect 失敗事件統計與排行,故 retentionDays 須對齊 ClickHouse gpTtlDays(V5-M2),避免回補超過 TTL 的日子寫入 0 失敗
 *   - VP-1 上線前 / vpn_session_day 為 nodata 或尚無日結紀錄 → 丟 RollupNoDataError(不寫 0,報告 R9/R10 標資料不足)
 */
export function createVpnReportSource(
  vpnStore: VpnSessionQueryStore,
  gpReader: GpQueryReader,
  retentionDays = 365,
): ReportSource {
  return {
    code: 'vpn',
    label: 'VPN(GlobalProtect)',
    retentionDays,
    async rollupDay(day, signal) {
      const { fromMs, toMs } = taipeiDayBoundsMs(day);
      const dayRows = await vpnStore.readDays(day, day);
      const dayStatus = dayRows[0];
      if (!dayStatus || dayStatus.status === 'nodata') {
        const reason = dayStatus?.error ?? `VPN ${day} 尚無日結資料(可能早於 VP-1 上線日)`;
        throw new RollupNoDataError(reason);
      }
      if (dayStatus.status === 'failed') {
        throw new Error(`VPN ${day} 日結失敗(${dayStatus.error ?? '未知錯誤'}),稍後重試`);
      }

      const [sessions, failSummary, failTopIps] = await Promise.all([
        vpnStore.readSessions({ fromDay: day, toDay: day, includePrevDay: true }),
        gpReader.failureSummary(fromMs, toMs, undefined, signal),
        gpReader.failureTopIps(fromMs, toMs, { limit: 50 }, signal),
      ]);

      const validDays = new Set([day]);
      const users = new Set<string>();
      let sessionCount = 0;
      let totalSec = 0;
      let foreignSuccess = 0;

      for (const s of sessions) {
        if (!isCountedSession(s)) continue;
        if (s.loginDay === day) {
          sessionCount++;
          users.add(s.account);
          const reg = s.region.trim().toUpperCase();
          if (reg && reg !== 'TW') foreignSuccess++;
        }
        if (s.logoutAt !== null) {
          for (const seg of splitByDay(s.loginAt, s.logoutAt)) {
            if (seg.day === day) {
              totalSec += seg.seconds;
              users.add(s.account);
            }
          }
        }
      }

      const conc = compute15MinConcurrency(sessions, day, day, toMs, validDays);
      // 保留小數 2 位精度:totalSec / 3600 * 100 = totalSec / 36
      const scaledHours = Math.round((totalSec / 3600) * VPN_HOURS_SCALE);

      return {
        metrics: {
          [VPN_METRICS.users]: users.size,
          [VPN_METRICS.sessions]: sessionCount,
          [VPN_METRICS.hours]: scaledHours,
          [VPN_METRICS.peakConcurrent]: conc.peak,
          [VPN_METRICS.fail]: failSummary.totalFailures,
          [VPN_METRICS.failIps]: failSummary.uniqueIps,
          [VPN_METRICS.foreignSuccess]: foreignSuccess,
        },
        tops: {
          [TOP_DIMENSIONS.failCountry]: failSummary.topCountries.slice(0, 50).map((c) => ({
            name: c.region,
            value: c.count,
            extra: null,
          })),
          [TOP_DIMENSIONS.failIp]: failTopIps.slice(0, 50).map((ip) => ({
            name: ip.publicIp,
            value: ip.failCount,
            extra: JSON.stringify({ region: ip.region, everSucceeded: ip.everSucceeded }),
          })),
        },
      };
    },
  };
}
