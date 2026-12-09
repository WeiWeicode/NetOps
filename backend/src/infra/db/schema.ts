/**
 * NetOps SQL Server 2012 資料表定義(docs/DATABASE.md;對齊 deploy/db/02-netops-tables.sql;ARCHITECTURE D51)。
 * 放在 Gateway 既有資料庫(giganexus_gw / giganexus_gw_test / giganexus_gw_poc_test)的獨立 schema [netops]。
 * schema 由 DBA 透過 DB-0 建立(.existing()),migration 不建立 schema、不讀寫 gw.* 或 file_svc.*。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  customType,
  date,
  datetime2,
  foreignKey,
  index,
  int,
  mssqlSchema,
  nvarchar,
  primaryKey,
  smallint,
  unique,
  varchar,
} from 'drizzle-orm/mssql-core';

export const netopsSchema = mssqlSchema('netops').existing();

/**
 * ROWVERSION(樂觀鎖,同 Gateway bff/src/db/schema/common.ts)。
 * 由 SQL Server 自動維護,應用程式只讀取並在 UPDATE 的 WHERE 比對。
 */
export const rowversion = customType<{ data: Buffer; driverData: Buffer; notNull: true; default: true }>({
  dataType() {
    return 'rowversion';
  },
});

export function rowVerToHex(v: Buffer): string {
  return v.toString('hex');
}

export function rowVerFromHex(hex: string): Buffer {
  if (!/^[0-9a-f]{16}$/i.test(hex)) throw new Error('row_ver 格式錯誤');
  return Buffer.from(hex, 'hex');
}

/** 時間一律以 UTC 儲存(DATETIME2(3)) */
export const utcNow = sql`sysutcdatetime()`;
const ts = (name: string) => datetime2(name, { precision: 3 });

// ===== 事件單(docs/DATABASE.md §1)=====

export const incident = netopsSchema.table(
  'incident',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    code: varchar('code', { length: 20 }).notNull(),
    title: nvarchar('title', { length: 100 }).notNull(),
    severity: varchar('severity', { length: 10 }).notNull(),
    category: varchar('category', { length: 30 }).notNull(),
    status: varchar('status', { length: 20 }).notNull(),
    sources: varchar('sources', { length: 100 }).notNull(),
    occurredFrom: ts('occurred_from'),
    occurredTo: ts('occurred_to'),
    assigneeEmp: nvarchar('assignee_emp', { length: 20 }),
    assigneeName: nvarchar('assignee_name', { length: 50 }),
    openedAt: ts('opened_at').notNull(),
    openedByEmp: nvarchar('opened_by_emp', { length: 20 }).notNull(),
    openedByName: nvarchar('opened_by_name', { length: 50 }).notNull(),
    resolvedAt: ts('resolved_at'),
    resolution: nvarchar('resolution', { length: 2000 }),
    rootCause: varchar('root_cause', { length: 30 }),
    updatedAt: ts('updated_at').notNull(),
    updatedByEmp: nvarchar('updated_by_emp', { length: 20 }).notNull(),
    rowVer: rowversion('row_ver').notNull(),
  },
  (t) => [
    unique('uq_incident_code').on(t.code),
    index('ix_incident_status_opened').on(t.status, t.openedAt),
    index('ix_incident_opened').on(t.openedAt),
    index('ix_incident_occurred').on(t.occurredFrom, t.occurredTo),
  ],
);

export const incidentKey = netopsSchema.table(
  'incident_key',
  {
    incidentId: bigint('incident_id', { mode: 'number' }).notNull(),
    keyType: varchar('key_type', { length: 20 }).notNull(),
    keyValue: nvarchar('key_value', { length: 200 }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_incident_key', columns: [t.incidentId, t.keyType, t.keyValue] }),
    foreignKey({ name: 'fk_incident_key_incident', columns: [t.incidentId], foreignColumns: [incident.id] }),
    index('ix_incident_key_value').on(t.keyType, t.keyValue),
  ],
);

/** 證據快照:只 INSERT,netops_app_role 被 DENY UPDATE / DELETE */
export const incidentEvidence = netopsSchema.table(
  'incident_evidence',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    incidentId: bigint('incident_id', { mode: 'number' }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    kind: varchar('kind', { length: 20 }).notNull(),
    eventFrom: ts('event_from'),
    eventTo: ts('event_to'),
    summary: nvarchar('summary', { length: 500 }).notNull(),
    data: nvarchar('data', { length: 'max' }).notNull(),
    link: nvarchar('link', { length: 1000 }),
    capturedAt: ts('captured_at').notNull(),
    capturedByEmp: nvarchar('captured_by_emp', { length: 20 }).notNull(),
    capturedByName: nvarchar('captured_by_name', { length: 50 }).notNull(),
  },
  (t) => [
    foreignKey({ name: 'fk_incident_evidence_incident', columns: [t.incidentId], foreignColumns: [incident.id] }),
    index('ix_incident_evidence_incident').on(t.incidentId),
  ],
);

/** 處理時間軸:只 INSERT,netops_app_role 被 DENY UPDATE / DELETE */
export const incidentEntry = netopsSchema.table(
  'incident_entry',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    incidentId: bigint('incident_id', { mode: 'number' }).notNull(),
    at: ts('at').notNull(),
    byEmp: nvarchar('by_emp', { length: 20 }).notNull(),
    byName: nvarchar('by_name', { length: 50 }).notNull(),
    type: varchar('type', { length: 20 }).notNull(),
    text: nvarchar('text', { length: 2000 }),
    meta: nvarchar('meta', { length: 'max' }),
  },
  (t) => [
    foreignKey({ name: 'fk_incident_entry_incident', columns: [t.incidentId], foreignColumns: [incident.id] }),
    index('ix_incident_entry_incident_at').on(t.incidentId, t.at),
  ],
);

export const incidentSeq = netopsSchema.table('incident_seq', {
  year: smallint('year').primaryKey(),
  lastNo: int('last_no').notNull(),
});

// ===== 每日統計(docs/DATABASE.md §2)=====

export const dailyMetric = netopsSchema.table(
  'daily_metric',
  {
    day: date('day', { mode: 'string' }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    metric: varchar('metric', { length: 50 }).notNull(),
    value: bigint('value', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ name: 'pk_daily_metric', columns: [t.day, t.source, t.metric] })],
);

export const dailyTop = netopsSchema.table(
  'daily_top',
  {
    day: date('day', { mode: 'string' }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    dimension: varchar('dimension', { length: 30 }).notNull(),
    rankNo: smallint('rank_no').notNull(),
    name: nvarchar('name', { length: 200 }).notNull(),
    value: bigint('value', { mode: 'number' }).notNull(),
    extra: nvarchar('extra', { length: 400 }),
  },
  (t) => [primaryKey({ name: 'pk_daily_top', columns: [t.day, t.source, t.dimension, t.rankNo] })],
);

export const dailyRollupStatus = netopsSchema.table(
  'daily_rollup_status',
  {
    day: date('day', { mode: 'string' }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    rollupVersion: int('rollup_version').notNull(),
    status: varchar('status', { length: 10 }).notNull(),
    error: nvarchar('error', { length: 500 }),
    computedAt: ts('computed_at').notNull(),
  },
  (t) => [primaryKey({ name: 'pk_daily_rollup_status', columns: [t.day, t.source] })],
);

// ===== 管理報告(docs/DATABASE.md §3)=====

export const report = netopsSchema.table(
  'report',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    type: varchar('type', { length: 10 }).notNull(),
    periodKey: varchar('period_key', { length: 10 }).notNull(),
    status: varchar('status', { length: 10 }).notNull(),
    summary: nvarchar('summary', { length: 2000 }),
    content: nvarchar('content', { length: 'max' }).notNull(),
    missingDays: nvarchar('missing_days', { length: 400 }),
    generatedAt: ts('generated_at').notNull(),
    publishedAt: ts('published_at'),
    publishedByEmp: nvarchar('published_by_emp', { length: 20 }),
    publishedByName: nvarchar('published_by_name', { length: 50 }),
    rowVer: rowversion('row_ver').notNull(),
  },
  (t) => [unique('uq_report_type_period').on(t.type, t.periodKey)],
);

export const reportHistory = netopsSchema.table(
  'report_history',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull(),
    summary: nvarchar('summary', { length: 2000 }),
    content: nvarchar('content', { length: 'max' }).notNull(),
    publishedAt: ts('published_at'),
    archivedAt: ts('archived_at').notNull(),
  },
  (t) => [
    foreignKey({ name: 'fk_report_history_report', columns: [t.reportId], foreignColumns: [report.id] }),
    index('ix_report_history_report').on(t.reportId),
  ],
);

// ===== VPN 連線紀錄(VP-2;docs/VPN-REPORT-PLAN.md §3、§4 選項 A ②;需求方 2026-12-09 Q2:保留 3 年)=====
// 由 netops-api 每天 03:00 從 ClickHouse netops.pa_globalprotect(VP-1)配對登入 / 登出後寫入;
// 同一天(login_day,台灣日期)整批刪除再寫入(冪等)。超過保留年限由同一個排程刪除(modules/vpn/service.ts)。
// account、account_raw、machine 等是 PA 送來的原值(含網際網路上未驗證用戶端的字串):輸出畫面與匯出時要跳脫(VP-3 / VP-4)。

export const vpnSession = netopsSchema.table(
  'vpn_session',
  {
    id: bigint('id', { mode: 'number' }).identity().primaryKey(),
    /** 登入日(台灣日期):每日日結以這一欄整批取代 */
    loginDay: date('login_day', { mode: 'string' }).notNull(),
    /** 正規化帳號(去網域前綴與 @ 後網域、去空白、大寫),例 S000001;欄名不用 user(T-SQL 保留字) */
    account: nvarchar('account', { length: 256 }).notNull(),
    accountRaw: nvarchar('account_raw', { length: 256 }).notNull(),
    machine: nvarchar('machine', { length: 256 }).notNull(),
    loginAt: ts('login_at').notNull(),
    /** 登出時間;unknown(24 小時沒有登出)與 open(尚未結束)為 NULL */
    logoutAt: ts('logout_at'),
    /** 時長(秒);unknown、open 為 NULL(不計入統計,Q4) */
    durationSec: int('duration_sec'),
    /** logout / expired / relogin / unknown / open */
    endReason: varchar('end_reason', { length: 10 }).notNull(),
    publicIp: varchar('public_ip', { length: 45 }).notNull(),
    privateIp: varchar('private_ip', { length: 45 }).notNull(),
    region: nvarchar('region', { length: 64 }).notNull(),
    clientVer: nvarchar('client_ver', { length: 64 }).notNull(),
    os: nvarchar('os', { length: 64 }).notNull(),
    computedAt: ts('computed_at').notNull(),
  },
  (t) => [
    index('ix_vpn_session_day').on(t.loginDay),
    index('ix_vpn_session_account').on(t.account, t.loginAt),
    index('ix_vpn_session_login').on(t.loginAt),
  ],
);

/** 每一天的日結狀態:final 已定稿;partial 還有未結束的連線(隔天再結);failed 失敗(每小時重試);nodata 沒有原始資料 */
export const vpnSessionDay = netopsSchema.table(
  'vpn_session_day',
  {
    day: date('day', { mode: 'string' }).notNull(),
    status: varchar('status', { length: 10 }).notNull(),
    sessionCount: int('session_count').notNull(),
    openCount: int('open_count').notNull(),
    pairVersion: smallint('pair_version').notNull(),
    error: nvarchar('error', { length: 500 }),
    computedAt: ts('computed_at').notNull(),
  },
  (t) => [primaryKey({ name: 'pk_vpn_session_day', columns: [t.day] })],
);
