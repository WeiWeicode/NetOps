/**
 * VP-6 #2: 92 天 VPN 查詢端到端計時量測腳本(純記憶體假資料 + 真實 Fastify 路由 / VpnQueryService)
 * 執行方式:cd backend && npx tsx scripts/bench-vpn-92d.ts
 * 目的:在測試區真實與高載資料量級下量測 92 天各 VPN API 與串流 Excel 匯出耗時及記憶體變化,確認符合路由逾時(AGENT §7.3:預設 10s,最長 60s)。
 */
import { performance } from 'node:perf_hooks';
import { createVpnQueryService } from '../src/modules/vpn/query-service.js';
import { taipeiDay, taipeiDayStart } from '../src/modules/vpn/core/pairing.js';
import type { GpFailureDailyRow, GpQueryReader } from '../src/infra/clickhouse/gp-reader.js';
import type { VpnDayRow, VpnSessionQueryStore, VpnSessionRow } from '../src/infra/db/vpn-sessions.js';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-10T10:00:00+08:00');
const FROM_DAY = '2026-09-10';
const TO_DAY = '2026-12-10'; // 含起訖共 92 天

interface Scenario {
  name: string;
  users: number;
  sessionsPerDay: number;
  failuresPerDay: number;
}

function buildDataset(sc: Scenario) {
  const fromMs = taipeiDayStart(FROM_DAY);
  const toDayStart = taipeiDayStart(TO_DAY);
  const days: VpnDayRow[] = [];
  const sessions: VpnSessionRow[] = [];
  const failDaily: GpFailureDailyRow[] = [];

  // 含上一期 92 天 + 本期 92 天(供 overview / export 上一期比較)
  const totalStartMs = fromMs - 92 * DAY_MS;
  for (let ms = totalStartMs; ms < toDayStart; ms += DAY_MS) {
    const day = taipeiDay(ms);
    days.push({
      day,
      status: 'final',
      sessionCount: sc.sessionsPerDay,
      openCount: 0,
      pairVersion: 1,
      error: null,
      computedAt: new Date(ms + 2 * DAY_MS).toISOString(),
    });
    for (let i = 0; i < sc.sessionsPerDay; i++) {
      const uid = i % sc.users;
      const account = `S${String(100000 + uid)}`;
      const loginAt = ms + ((i * 53_123) % (16 * 3_600_000)) + 7 * 3_600_000;
      const dur = 1800 + ((i * 997) % 14_400);
      const logoutAt = loginAt + dur * 1000;
      sessions.push({
        account,
        accountRaw: `gsmctw\\${account}`,
        machine: `NB-${String(uid).padStart(4, '0')}`,
        loginDay: day,
        loginAt,
        logoutAt,
        durationSec: dur,
        endReason: i % 19 === 0 ? 'expired' : 'logout',
        publicIp: `203.0.113.${(i % 250) + 1}`,
        privateIp: `10.99.${Math.floor(uid / 250)}.${(uid % 250) + 1}`,
        region: i % 37 === 0 ? 'US' : 'TW',
        clientVer: i % 3 === 0 ? '6.2.4' : '6.2.2',
        os: i % 5 === 0 ? 'MacOS 14' : 'Windows 11',
      });
    }
    failDaily.push({
      day,
      loginSuccess: sc.sessionsPerDay,
      portalAuth: Math.round(sc.failuresPerDay * 0.75),
      gatewayAuth: Math.round(sc.failuresPerDay * 0.2),
      otherFail: Math.round(sc.failuresPerDay * 0.05),
      totalFail: sc.failuresPerDay,
    });
  }

  // 今日即時事件(ClickHouse)
  const todayEvents = Array.from({ length: Math.min(sc.sessionsPerDay, 400) }, (_, i) => {
    const uid = i % sc.users;
    const account = `S${String(100000 + uid)}`;
    const loginMs = toDayStart + ((i * 17_000) % (8 * 3_600_000)) + 3_600_000;
    return [
      {
        time: loginMs,
        account,
        accountRaw: account,
        machine: `NB-${String(uid).padStart(4, '0')}`,
        eventId: 'gateway-register',
        stage: 'login',
        status: 'success',
        publicIp: `203.0.113.${(i % 250) + 1}`,
        privateIp: `10.99.0.${(i % 250) + 1}`,
        region: 'TW',
        clientVer: '6.2.4',
        os: 'Windows 11',
        description: '',
      },
      ...(i % 4 !== 0
        ? [
            {
              time: Math.min(loginMs + 3_600_000, NOW_MS - 60_000),
              account,
              accountRaw: account,
              machine: `NB-${String(uid).padStart(4, '0')}`,
              eventId: 'gateway-logout',
              stage: 'logout',
              status: 'success',
              publicIp: `203.0.113.${(i % 250) + 1}`,
              privateIp: `10.99.0.${(i % 250) + 1}`,
              region: 'TW',
              clientVer: '6.2.4',
              os: 'Windows 11',
              description: 'client logout',
            },
          ]
        : []),
    ];
  }).flat();

  const store: VpnSessionQueryStore = {
    async readDays(fromDay, toDay) {
      return days.filter((d) => d.day >= fromDay && d.day <= toDay);
    },
    async readSessions(q) {
      const startDay = q.includePrevDay ? taipeiDay(taipeiDayStart(q.fromDay) - DAY_MS) : q.fromDay;
      const out: VpnSessionRow[] = [];
      for (const s of sessions) {
        if (s.loginDay < startDay || s.loginDay > q.toDay) continue;
        if (q.region && s.region !== q.region) continue;
        if (q.accounts?.length && !q.accounts.includes(s.account)) continue;
        out.push(s);
        if (q.maxRows !== undefined && out.length >= q.maxRows) break;
      }
      return out;
    },
    async querySessionsPage(q) {
      const filtered = sessions.filter((s) => s.loginDay >= q.fromDay && s.loginDay <= q.toDay);
      const start = (q.page - 1) * q.pageSize;
      return { items: filtered.slice(start, start + q.pageSize), total: filtered.length };
    },
    async querySessionsSlice(q, offset, limit) {
      const filtered = sessions.filter((s) => s.loginDay >= q.fromDay && s.loginDay <= q.toDay);
      return { items: filtered.slice(offset, offset + limit), total: filtered.length };
    },
    async countDistinctUsers(fromDay, toDay) {
      const set = new Set<string>();
      for (const s of sessions) if (s.loginDay >= fromDay && s.loginDay <= toDay) set.add(s.account);
      return set.size;
    },
    async replaceDay() {},
    async recordDay() {},
    async purgeBefore() {
      return 0;
    },
  };

  const reader: GpQueryReader = {
    async earliest() {
      return totalStartMs;
    },
    async sessionEvents(fMs, tMs) {
      return todayEvents.filter((e) => e.time >= fMs && e.time < tMs);
    },
    async sessionRawEvents() {
      return [];
    },
    async failureDailyStats(fMs, tMs) {
      const f = taipeiDay(fMs);
      const t = taipeiDay(tMs - 1);
      return failDaily.filter((r) => r.day >= f && r.day <= t);
    },
    async failureSummary() {
      const totalFailures = sc.failuresPerDay * 92;
      return {
        totalFailures,
        distinctIps: 420,
        distinctAccounts: 310,
        nonCompanyFailures: Math.round(totalFailures * 0.8),
        suspiciousIps: 2,
      };
    },
    async failureTopIps() {
      return Array.from({ length: 10 }, (_, i) => ({
        publicIp: `198.51.100.${i + 1}`,
        region: 'DE',
        failCount: 5000 - i * 300,
        distinctAccounts: 40 + i,
        everSucceeded: i === 0,
      }));
    },
    async failureEventsPage(q) {
      return {
        total: sc.failuresPerDay * 92,
        items: Array.from({ length: q.pageSize }, (_, i) => ({
          time: NOW_MS - i * 60_000,
          account: `attacker${i}`,
          accountRaw: `attacker${i}`,
          machine: '',
          eventId: 'portal-auth',
          stage: 'login',
          publicIp: `198.51.100.${(i % 10) + 1}`,
          region: 'DE',
          auth: 'LDAP',
          error: 'Authentication failed',
          description: '',
          portal: 'GP-Portal',
        })),
      };
    },
  };

  return { store, reader, periodSessions: sc.sessionsPerDay * 91 };
}

async function runScenario(sc: Scenario) {
  const { store, reader, periodSessions } = buildDataset(sc);
  const svc = createVpnQueryService({ store, reader, now: () => NOW_MS });

  console.log(`\n=== ${sc.name} (92 天: ${FROM_DAY} ~ ${TO_DAY}, 本期歷史連線 ~${periodSessions.toLocaleString()} 筆) ===`);
  const measure = async (label: string, fn: () => Promise<number>) => {
    const mem0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const size = await fn();
    const ms = performance.now() - t0;
    const memDeltaMb = (process.memoryUsage().heapUsed - mem0) / (1024 * 1024);
    console.log(`  ${label.padEnd(28)} ${ms.toFixed(1).padStart(8)} ms | heapΔ ${memDeltaMb >= 0 ? '+' : ''}${memDeltaMb.toFixed(1).padStart(6)} MB | metric=${size}`);
  };

  await measure('GET /v1/vpn/days', async () => (await svc.days({ from: FROM_DAY, to: TO_DAY })).items.length);
  await measure('GET /v1/vpn/overview', async () => (await svc.overview({ from: FROM_DAY, to: TO_DAY })).dailyTrend.length);
  await measure('GET /v1/vpn/people', async () => (await svc.people({ from: FROM_DAY, to: TO_DAY })).topUsers.length);
  await measure('GET /v1/vpn/sessions', async () => (await svc.sessions({ from: FROM_DAY, to: TO_DAY, page: 1, pageSize: 50 })).items.length);
  await measure('GET /v1/vpn/timeline (10人)', async () => (await svc.timeline({ from: FROM_DAY, to: TO_DAY })).people.length);
  await measure('GET /v1/vpn/failures', async () => (await svc.failures({ from: FROM_DAY, to: TO_DAY, page: 1, pageSize: 50 })).items.length);
  await measure('GET /v1/vpn/export.xlsx', async () => {
    const { stream } = await svc.exportExcelStream({ from: FROM_DAY, to: TO_DAY });
    let bytes = 0;
    for await (const chunk of stream) bytes += (chunk as Buffer).length;
    return bytes;
  });
}

async function main() {
  await runScenario({ name: '情境 A: 測試區 / 一般正式區量級', users: 150, sessionsPerDay: 300, failuresPerDay: 1000 });
  await runScenario({ name: '情境 B: 高載量級(接近 10 萬筆匯出上限)', users: 400, sessionsPerDay: 1000, failuresPerDay: 5000 });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
