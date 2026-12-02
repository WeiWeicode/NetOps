/**
 * AD 儀表板(AV-2;docs/AD-VIZ-PLAN.md §3.1 C1–C11):一支 API 一次回全部圖表的資料(畫面一個請求、快取一份),同 pa-insight。
 *   C1 指標(含前一期)、C2 趨勢:彙總表 ad_heat_*(保留 1 / 5 年);C1 本期和 C2 同粒度加總,kpi.coverFrom / partial 標示實際涵蓋起點(AC-02)
 *   無帳號的驗證失敗(4776 帳號空白,AC-01):不算登入失敗,另列 noAccountAuthFails(原始表)
 *   C3–C11:原始表 ad_events(正式區 90 天、測試區 3 天);期間早於原始表保留的部分不查,coverage.rawFrom / rawPartial 標示
 * 期間 from / to 為 'YYYY-MM-DD'(含當天),最長 AD_INSIGHT_MAX_DAYS 天;實際計算(沒命中快取)全系統同時 AD_INSIGHT_CONCURRENCY 個,超過回 429。
 * 快取只存 ClickHouse 的結果(帳號、IP、次數);姓名、部門在回應前才由 IP 對照表連動(對照表改了馬上生效,個資不進 Redis)。
 */
import { AppError } from '../../errors.js';
import type { AdChartReader, AdHeatRow, AdSliceData } from '../../infra/clickhouse/ad-charts.js';
import { normalizeAdAccount, type SourceRelation } from '../ip-names/account.js';
import type { HeatGrain } from '../../infra/clickhouse/heat.js';
import { ClickHouseError } from '../../infra/clickhouse/index.js';
import type { DashboardCache } from '../../infra/redis/cache.js';
import { ACCOUNT_CHANGES, SECURITY_EVENTS } from '../ad/core/adlog.js';
import { dayText, isoTaipei, parseDay, taipeiDayOf } from '../pa-heat/heat.js';
import { accountInfo, adUnavailable, deptOf, holderOfIp, max24h, ownerView, REPEATED_LOCKOUTS, type AdLinker, type DeptGroup, type Holder, type Owner } from './link.js';

const DAY_MS = 86_400_000;
/** 期間上限(同 pa-insight;原始表正式區保留 90 天) */
export const AD_INSIGHT_MAX_DAYS = 90;
/** 可查的最早日期(每天彙總保留 5 年) */
const EARLIEST_DAYS = 5 * 365;
export const AD_INSIGHT_CONCURRENCY = 2;
export const AD_INSIGHT_RETRY_AFTER_SEC = 5;
/**
 * 一個儀表板全部查詢的總期限(毫秒;路由 x-timeout-ms 40000):逾時中止所有查詢(ClickHouse 也停止),回 503,
 * 不讓 BFF 逾時累積斷路器失敗(資安審查 M1)
 */
export const AD_INSIGHT_DEADLINE_MS = 35_000;
const GRAIN_MS: Record<HeatGrain, number> = { '5m': 300_000, '1h': 3600_000, '1d': DAY_MS };
/** C3 / C4 / C6 排行筆數 */
export const AD_TOP = 15;
/** 帳號統計最多幾個(C8 部門彙總的範圍) */
export const ACCOUNT_LIMIT = 5000;
/** C7 散佈圖最多幾個來源 IP */
export const SPRAY_LIMIT = 200;
/** 無帳號的驗證失敗最多列幾個來源工作站 */
export const NO_ACCOUNT_LIMIT = 50;
/** C9 特權異動最多幾筆 */
export const PRIV_LIMIT = 200;
const SEC_NAMES = SECURITY_EVENTS as Record<number, string>;
const ACTIONS = ACCOUNT_CHANGES as Record<number, string>;

export interface AdInsightDeps {
  reader: AdChartReader | null;
  cache: DashboardCache;
  linker: AdLinker;
  /** ad_events 保留天數(config.ad.ttlDays) */
  rawTtlDays: number;
  log: { warn(o: object, m: string): void };
  now?: () => number;
  /** 總期限(測試縮短) */
  deadlineMs?: number;
}

export interface AdInsightQuery {
  from: string;
  to: string;
  includeMachine?: boolean;
}

/** C2 趨勢粒度:≤ 31 天每小時,其他每天(AD-VIZ-PLAN §3.1) */
export const adTrendGrain = (days: number): '1h' | '1d' => (days <= 31 ? '1h' : '1d');
/** C10 / C11 粒度:≤ 2 天每小時,其他每天 */
export const adDetailGrain = (days: number): '1h' | '1d' => (days <= 2 ? '1h' : '1d');

const sumHeat = (rows: AdHeatRow[]) =>
  rows.reduce(
    (s, r) => ({ total: s.total + r.total, issue: s.issue + r.issue, fail: s.fail + r.fail, lockout: s.lockout + r.lockout, priv: s.priv + r.priv, accountChanges: s.accountChanges + r.accountChanges }),
    { total: 0, issue: 0, fail: 0, lockout: 0, priv: 0, accountChanges: 0 },
  );

/**
 * 每格的時間(只到現在);沒有列的格子:since 之後 0、之前 null。
 * AD 事件量小,一格沒有事件是常態(和 PA TRAFFIC 不同),所以 since 之後缺列當 0,不列成缺口
 */
export function fillSeries<R extends { t: number }, V>(fromMs: number, toMs: number, stepMs: number, rows: R[], since: number | null, now: number, pick: (r: R | null) => V): { t: number; v: V | null }[] {
  const by = new Map(rows.map((x) => [x.t, x]));
  const out: { t: number; v: V | null }[] = [];
  for (let t = fromMs; t < toMs && t <= now; t += stepMs) {
    const r = by.get(t) ?? null;
    out.push({ t, v: r ? pick(r) : since !== null && t >= since ? pick(null) : null });
  }
  return out;
}

export function createAdInsightService(d: AdInsightDeps) {
  const now = d.now ?? Date.now;

  function range(q: AdInsightQuery) {
    const bad = (field: string, message: string) => new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field, message }]);
    const fromMs = parseDay(q.from);
    const toDay = parseDay(q.to);
    if (Number.isNaN(fromMs) || dayText(fromMs) !== q.from) throw bad('from', '日期不正確');
    if (Number.isNaN(toDay) || dayText(toDay) !== q.to) throw bad('to', '日期不正確');
    const today = taipeiDayOf(now());
    if (fromMs < today - EARLIEST_DAYS * DAY_MS) throw bad('from', `最早只能查 ${EARLIEST_DAYS / 365} 年內`);
    if (toDay < fromMs) throw bad('to', '結束日期不可早於開始日期');
    if (toDay > today) throw bad('to', '結束日期不可晚於今天');
    const days = Math.round((toDay - fromMs) / DAY_MS) + 1;
    if (days > AD_INSIGHT_MAX_DAYS) throw bad('to', `期間最長 ${AD_INSIGHT_MAX_DAYS} 天`);
    return { from: q.from, to: q.to, fromMs, toMs: toDay + DAY_MS, days };
  }

  /** 原始表最早可查的時間(今天 00:00 −(保留天數 − 1)天;同 pa-heat hotFloor) */
  const rawFloor = () => taipeiDayOf(now()) - (Math.max(1, d.rawTtlDays) - 1) * DAY_MS;

  const reader = () => {
    if (!d.reader) throw adUnavailable();
    return d.reader;
  };

  let running = 0;
  async function load<T>(key: object, live: boolean, run: () => Promise<T>): Promise<T> {
    const limited = async () => {
      if (running >= AD_INSIGHT_CONCURRENCY)
        throw new AppError(429, 'NETOPS_INSIGHT_BUSY', `儀表板查詢較多,請 ${AD_INSIGHT_RETRY_AFTER_SEC} 秒後再試`, { retryAfter: AD_INSIGHT_RETRY_AFTER_SEC });
      running++;
      try {
        return await run();
      } finally {
        running--;
      }
    };
    try {
      return await d.cache.cached('ad-insight', key, live ? 60 : 600, limited, { longTtl: !live });
    } catch (err) {
      if (!(err instanceof ClickHouseError)) throw err;
      d.log.warn({ code: err.code, status: err.status }, 'ClickHouse AD 儀表板查詢失敗');
      throw adUnavailable({ code: err.code, status: err.status });
    }
  }

  async function insight(q: AdInsightQuery) {
    const r = range(q);
    const h = reader();
    const t = now();
    const includeMachine = q.includeMachine === true;
    const g = adTrendGrain(r.days);
    const dg = adDetailGrain(r.days);
    const len = r.toMs - r.fromMs;
    const floor = rawFloor();
    const rawFrom = Math.max(r.fromMs, floor);
    const hasRaw = rawFrom < r.toMs;
    const live = r.toMs > t - 3600_000;
    // 查詢依序執行(一個儀表板最多同時佔 ClickHouse 1 個查詢名額)
    // v:快取內容的版本(2026-12-02 AC-01 / AC-02 / AC-08 改了欄位,舊快取不沿用)
    const data = await load({ v: 2, from: r.from, to: r.to, includeMachine, rawFrom }, live, async () => {
      const sg = AbortSignal.timeout(d.deadlineMs ?? AD_INSIGHT_DEADLINE_MS);
      return {
        trend: await h.heatRows(g, r.fromMs, r.toMs, sg),
        since: await h.heatEarliest(g, sg),
        prev: await h.heatRows('1d', r.fromMs - len, r.fromMs, sg),
        daySince: g === '1d' ? null : await h.heatEarliest('1d', sg),
        accounts: hasRaw ? await h.accountStats(rawFrom, r.toMs, { includeMachine, limit: ACCOUNT_LIMIT }, sg) : [],
        reasons: hasRaw ? await h.failReasons(rawFrom, r.toMs, 20, sg) : [],
        sources: hasRaw ? await h.failSources(rawFrom, r.toMs, SPRAY_LIMIT, sg) : [],
        priv: hasRaw ? await h.privChanges(rawFrom, r.toMs, PRIV_LIMIT + 1, sg) : [],
        lifecycle: hasRaw ? await h.lifecycle(dg, rawFrom, r.toMs, sg) : [],
        dc: hasRaw ? await h.dcVolume(dg, rawFrom, r.toMs, sg) : [],
        noAccount: hasRaw ? await h.noAccountFails(rawFrom, r.toMs, NO_ACCOUNT_LIMIT, sg) : { total: 0, sources: 0, items: [] },
      };
    });

    // C1:本期和 C2 同一份彙總(≤ 31 天每小時、其他每天;期間對齊整天)。彙總表最早的格子晚於期間開始時(測試區彙總只留 3 天),
    //   數字只涵蓋 coverFrom 起,partial = true(AC-02;原本用每天彙總,最早的一天常被 TTL 刪掉,比每小時彙總少一段,AC-03)
    //   前一期資料不足一整期時 prev 為 null
    const daySince = g === '1d' ? data.since : data.daySince;
    const cur = sumHeat(data.trend);
    const kpiFrom = data.since === null ? null : Math.max(r.fromMs, data.since);
    const prevComplete = daySince !== null && daySince <= r.fromMs - len;
    // C2
    const trend = fillSeries(r.fromMs, r.toMs, GRAIN_MS[g], data.trend, data.since, t, (x) => ({ fail: x?.fail ?? 0, lockout: x?.lockout ?? 0, priv: x?.priv ?? 0, accountChanges: x?.accountChanges ?? 0, total: x?.total ?? 0 }));
    // C3 / C4 / C8:帳號連動(回應前才查對照表)
    const infos = new Map(data.accounts.map((a) => [a.account, accountInfo(d.linker, a.account, a.fails ? a.failSrcIps : a.lockSrcIps)]));
    const topFail = data.accounts
      .filter((a) => a.fails > 0)
      .sort((a, b) => b.fails - a.fails || (b.lastFailAt ?? 0) - (a.lastFailAt ?? 0) || a.account.localeCompare(b.account))
      .slice(0, AD_TOP)
      .map((a) => {
        const info = infos.get(a.account)!;
        return { ...info, fails: a.fails, failSources: a.failSources, topReason: a.topReason, lastFailAt: a.lastFailAt === null ? null : isoTaipei(a.lastFailAt) };
      });
    const topLock = data.accounts
      .filter((a) => a.lockouts > 0)
      .sort((a, b) => b.lockouts - a.lockouts || (b.lastLockAt ?? 0) - (a.lastLockAt ?? 0) || a.account.localeCompare(b.account))
      .slice(0, AD_TOP)
      .map((a) => {
        const info = accountInfo(d.linker, a.account, a.lockSrcIps);
        // 鎖定時間最多取 LOCK_TIMES_MAX 筆(ad-charts.ts);超過時 90 天內任一 24 小時至少有 11 次,反覆鎖定的判斷不受影響
        const max = max24h(a.lockTimes);
        return {
          ...info,
          lockouts: a.lockouts,
          lastLockAt: a.lastLockAt === null ? null : isoTaipei(a.lastLockAt),
          workstations: a.lockWorkstations,
          max24h: max,
          repeated: max >= REPEATED_LOCKOUTS,
        };
      });
    const depts = new Map<string, { group: DeptGroup; deptCode: string; department: string; fails: number; lockouts: number; accounts: number }>();
    for (const a of data.accounts) {
      const dp = deptOf(infos.get(a.account)!);
      const agg = depts.get(dp.key) ?? { group: dp.group, deptCode: dp.deptCode, department: dp.department, fails: 0, lockouts: 0, accounts: 0 };
      agg.fails += a.fails;
      agg.lockouts += a.lockouts;
      agg.accounts += 1;
      depts.set(dp.key, agg);
    }
    const dcs = [...new Set(data.dc.map((x) => x.computer))].sort();
    const lifeFrom = hasRaw ? taipeiAligned(rawFrom, dg) : r.toMs;

    return {
      from: r.from,
      to: r.to,
      includeMachine,
      bucketSeconds: GRAIN_MS[g] / 1000,
      detailBucketSeconds: GRAIN_MS[dg] / 1000,
      coverage: { since: data.since === null ? null : isoTaipei(data.since), rawFrom: isoTaipei(floor), rawPartial: r.fromMs < floor },
      kpi: {
        ...cur,
        coverFrom: kpiFrom === null || kpiFrom >= r.toMs ? null : isoTaipei(kpiFrom),
        partial: kpiFrom === null || kpiFrom > r.fromMs,
        prev: prevComplete ? sumHeat(data.prev) : null,
        prevFrom: dayText(r.fromMs - len),
        prevTo: dayText(r.fromMs - DAY_MS),
      },
      trend: trend.map((p) => ({ t: isoTaipei(p.t), fail: p.v?.fail ?? null, lockout: p.v?.lockout ?? null, priv: p.v?.priv ?? null, accountChanges: p.v?.accountChanges ?? null, total: p.v?.total ?? null })),
      topFailAccounts: topFail,
      topLockouts: topLock,
      failReasons: data.reasons.map((x) => ({ reason: x.reason || '未知', count: x.count })),
      topFailSources: data.sources.slice(0, AD_TOP).map((x) => ({ ...x, holder: holderOfIp(d.linker, x.ip) })),
      spray: data.sources.map((x) => ({ ip: x.ip, accounts: x.accounts, fails: x.fails })),
      sprayTruncated: data.sources.length >= SPRAY_LIMIT,
      departments: [...depts.values()].sort((a, b) => b.fails + b.lockouts - (a.fails + a.lockouts) || (a.deptCode || a.department || a.group).localeCompare(b.deptCode || b.department || b.group)),
      accountsTruncated: data.accounts.length >= ACCOUNT_LIMIT,
      privChanges: data.priv.slice(0, PRIV_LIMIT).map((x) => ({
        time: isoTaipei(x.t),
        eventId: x.eventId,
        action: ACTIONS[x.eventId] ?? SEC_NAMES[x.eventId] ?? '',
        actor: x.actor,
        target: x.target,
        group: x.group,
        computer: x.computer,
        privileged: x.privileged,
      })),
      privChangesTruncated: data.priv.length > PRIV_LIMIT,
      lifecycle: fillSeries(lifeFrom, r.toMs, GRAIN_MS[dg], data.lifecycle, lifeFrom, t, (x) => ({
        created: x?.created ?? 0,
        deleted: x?.deleted ?? 0,
        disabled: x?.disabled ?? 0,
        enabled: x?.enabled ?? 0,
        passwordReset: x?.passwordReset ?? 0,
      })).map((p) => ({ t: isoTaipei(p.t), ...p.v! })),
      dcVolume: {
        computers: dcs,
        points: data.dc.map((x) => ({ t: isoTaipei(x.t), computer: x.computer, count: x.count })),
        // 每台 DC 期間內最後一筆事件(格子時間是格子開始,不代表最後有資料的時間;AC-08)
        lastEventAt: dcs.map((c) => ({ computer: c, at: isoTaipei(data.dc.reduce((m, x) => (x.computer === c && x.last > m ? x.last : m), 0)) })),
      },
      noAccountAuthFails: {
        total: data.noAccount.total,
        sources: data.noAccount.sources,
        workstations: data.noAccount.items.map((x) => ({ workstation: x.workstation, count: x.count, topReason: x.topReason || '未知', lastAt: isoTaipei(x.lastAt), dcs: x.dcs })),
        truncated: data.noAccount.sources > data.noAccount.items.length,
      },
      notes: [
        'DC Agent 狀態(C1 第 6 張卡)請用 GET /ad/agents',
        ...(r.fromMs < floor ? [`C3–C11 只含原始事件保留期限內(${dayText(floor)} 起)的資料;C1、C2 來自彙總表`] : []),
        ...(kpiFrom !== null && kpiFrom > r.fromMs ? [`C1、C2 只含彙總資料最早時間(${isoTaipei(kpiFrom)})起的資料`] : []),
        '登入失敗不含帳號空白的 4776(無帳號的驗證失敗,另列 noAccountAuthFails)',
        ...(includeMachine ? [] : ['C3、C4、C8 已排除電腦帳號(結尾 $);includeMachine=true 可顯示。C5–C7 一律含電腦帳號']),
        ...(data.accounts.length >= ACCOUNT_LIMIT ? [`帳號超過 ${ACCOUNT_LIMIT} 個,C4、C8 只依失敗 + 鎖定最多的 ${ACCOUNT_LIMIT} 個帳號計算`] : []),
      ],
      generatedAt: new Date(t).toISOString(),
    };
  }

  /**
   * AV-3 ad-account:單一帳號期間內的登入失敗與鎖定(AI 解析用,docs/AD-VIZ-PLAN.md §3.3)。
   * 沿用時段明細的查詢(reader.slice,不另寫 SQL;帳號是包含比對),再只留帳號正規化後完全相同的事件列;
   * 只回統計與彙整(時間分布、來源 IP 與持有者、原因、工作站),不回訊息(message)。期間規則同儀表板,只查原始事件保留期限內。
   */
  async function account(q: AdAccountQuery): Promise<AdAccountActivity> {
    const r = range(q);
    const norm = normalizeAdAccount(q.account);
    if (!norm.account || norm.account.length > 100) throw new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field: 'account', message: '帳號不正確' }]);
    const h = reader();
    const t = now();
    const floor = rawFloor();
    const rawFrom = Math.max(r.fromMs, floor);
    if (rawFrom >= r.toMs) throw new AppError(400, 'VALIDATION_FAILED', '參數驗證失敗', [{ field: 'from', message: `期間全部早於 AD 原始事件保留期限(${dayText(floor)} 起),沒有帳號明細可查` }]);
    const live = r.toMs > t - 3600_000;
    const data = await load({ kind: 'account', account: norm.account, rawFrom, to: r.to }, live, async () => {
      const sg = AbortSignal.timeout(d.deadlineMs ?? AD_INSIGHT_DEADLINE_MS);
      const f = { fromMs: rawFrom, toMs: r.toMs, account: norm.account };
      // 快取只放彙整需要的欄位:不含訊息摘要(summary)、actor / target 等(code review #2)
      const slim = (x: AdSliceData) => ({
        top: { accounts: x.top.accounts },
        more: x.more,
        rows: x.rows.map((y) => ({ time: y.time, eventId: y.eventId, account: y.account, ip: y.ip, reason: y.reason, workstation: y.workstation, computer: y.computer })),
      });
      return {
        fail: slim(await h.slice({ ...f, metric: 'fail' }, ACCOUNT_ROWS, ACCOUNT_CH_SECONDS, sg)),
        lock: slim(await h.slice({ ...f, metric: 'lockout' }, ACCOUNT_ROWS, ACCOUNT_CH_SECONDS, sg)),
      };
    });
    const same = (x: { account: string }) => normalizeAdAccount(x.account).account === norm.account;
    const fails = data.fail.rows.filter(same);
    const locks = data.lock.rows.filter(same);
    // 總數用 Top 帳號裡完全相同的那一列(包含比對可能混入相似帳號);列被截斷時分布只依最近的 ACCOUNT_ROWS 筆。
    // Top 帳號沒有完全相同的列(被相似帳號擠出 Top 10)且列被截斷時,總數只是下限(code review #4)
    const exactOf = (s: { top: { accounts: { key: string; count: number }[] }; more: boolean }, rows: number) => {
      const hit = s.top.accounts.find((x) => x.key === norm.account);
      return { n: hit?.count ?? rows, lowerBound: !hit && s.more };
    };
    const failN = exactOf(data.fail, fails.length);
    const lockN = exactOf(data.lock, locks.length);
    // 沒有事件時不回擁有者(避免用工號反查 IP 對照表的姓名與電腦;資安審查 M1),也不送 AI
    if (!fails.length && !locks.length)
      throw new AppError(404, 'NETOPS_AD_NO_DATA', `這段期間(${dayText(rawFrom)} 起的原始事件)這個帳號沒有登入失敗或鎖定紀錄`);
    const base = d.linker.linkAccount(norm.account);
    const count = <K extends string>(xs: K[]) => {
      const m = new Map<K, number>();
      for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1);
      return [...m].map(([key, n]) => ({ key, count: n })).sort((a, b) => b.count - a.count || String(a.key).localeCompare(String(b.key)));
    };
    const hourOf = (ms: number) => new Date(ms + 8 * 3600_000).getUTCHours();
    const byHour = (rows: { time: number }[]) => {
      const out = Array.from({ length: 24 }, () => 0);
      for (const x of rows) out[hourOf(x.time)]!++;
      return out;
    };
    const byDay = (rows: { time: number }[]) => count(rows.map((x) => dayText(taipeiDayOf(x.time)))).sort((a, b) => a.key.localeCompare(b.key));
    const sources = count(fails.map((x) => x.ip).filter(Boolean))
      .slice(0, ACCOUNT_TOP)
      .map((x) => {
        const l = d.linker.linkAccount(norm.account, x.key);
        return { ip: l.sourceIp ?? x.key, count: x.count, relation: l.relation, holder: l.source ? holderOfIp(d.linker, x.key) : null };
      });
    return {
      account: norm.account,
      employeeId: norm.employeeId,
      machine: norm.machine,
      from: r.from,
      to: r.to,
      rawFrom: isoTaipei(rawFrom),
      rawPartial: r.fromMs < floor,
      owner: ownerView(base),
      fails: failN.n,
      lockouts: lockN.n,
      countsLowerBound: failN.lowerBound || lockN.lowerBound,
      failRowsUsed: fails.length,
      lockRowsUsed: locks.length,
      truncated: data.fail.more || data.lock.more,
      firstFailAt: fails.length ? isoTaipei(fails[fails.length - 1]!.time) : null,
      lastFailAt: fails.length ? isoTaipei(fails[0]!.time) : null,
      failByHour: byHour(fails),
      failByDay: byDay(fails),
      lockByDay: byDay(locks),
      lockTimes: locks.slice(0, 20).map((x) => isoTaipei(x.time)),
      maxLock24h: max24h(locks.map((x) => x.time).reverse()),
      sources,
      reasons: count(fails.map((x) => x.reason)).slice(0, ACCOUNT_TOP),
      eventIds: count(fails.map((x) => String(x.eventId))).map((x) => ({ eventId: Number(x.key), count: x.count })),
      workstations: count([...fails, ...locks].map((x) => x.workstation)).slice(0, ACCOUNT_TOP),
      dcs: count([...fails, ...locks].map((x) => x.computer)).slice(0, ACCOUNT_TOP),
    };
  }

  return { insight, account, rawFloor };
}

/** ad-account 每類事件最多取幾筆(時間分布依這些列計算) */
export const ACCOUNT_ROWS = 2000;
/** ad-account 每個查詢的上限(秒) */
const ACCOUNT_CH_SECONDS = 20;
/** ad-account 來源 IP、原因、工作站最多列幾個 */
export const ACCOUNT_TOP = 10;

export interface AdAccountQuery {
  account: string;
  from: string;
  to: string;
}

/** ad-account 的彙整結果(AI 解析用;不含訊息原文) */
export interface AdAccountActivity {
  account: string;
  employeeId: string | null;
  machine: boolean;
  from: string;
  to: string;
  rawFrom: string;
  rawPartial: boolean;
  owner: Owner | null;
  fails: number;
  lockouts: number;
  /** 總次數只是下限(相似帳號太多,Top 帳號裡找不到完全相同的列,且事件列被截斷) */
  countsLowerBound: boolean;
  failRowsUsed: number;
  lockRowsUsed: number;
  truncated: boolean;
  firstFailAt: string | null;
  lastFailAt: string | null;
  /** 0–23 時(台灣時間)的登入失敗次數 */
  failByHour: number[];
  failByDay: { key: string; count: number }[];
  lockByDay: { key: string; count: number }[];
  /** 最近 20 次鎖定時間(新到舊) */
  lockTimes: string[];
  maxLock24h: number;
  sources: { ip: string; count: number; relation: SourceRelation; holder: Holder | null }[];
  reasons: { key: string; count: number }[];
  eventIds: { eventId: number; count: number }[];
  workstations: { key: string; count: number }[];
  dcs: { key: string; count: number }[];
}

/** 對齊到格子開始(台灣時間整點 / 整天) */
function taipeiAligned(ms: number, grain: '1h' | '1d'): number {
  return grain === '1d' ? taipeiDayOf(ms) : Math.floor(ms / 3600_000) * 3600_000;
}

export type AdInsightService = ReturnType<typeof createAdInsightService>;
