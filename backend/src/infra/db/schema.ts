/**
 * NetOps SQL Server 2012 資料表定義(docs/DATABASE.md;對齊 deploy/db/02-netops-tables.sql;ARCHITECTURE D51)。
 * 放在 Gateway 既有資料庫(giganexus_gw / giganexus_gw_test / giganexus_gw_poc_test)的獨立 schema [netops]。
 * schema 由 DBA 透過 DB-0 建立(.existing()),migration 不建立 schema、不讀寫 gw.* 或 file_svc.*。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bit,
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

// ===== AD 網域目錄快照(AO-2a;docs/AD-OBJECT-VPN-PLAN.md §4.3、§5.2、§5.3、§11 Q16;docs/DATABASE.md §5)=====
// 只存 §4.3 白名單屬性,不存密碼雜湊、憑證或照片;ad_object_change 只新增(netops_app_role 被 DENY UPDATE / DELETE)。

/** AD 網域物件目前狀態(user / group / computer / organizationalUnit) */
export const adObject = netopsSchema.table(
  'ad_object',
  {
    /** objectGUID(小寫 UUID),主鍵 */
    objectGuid: varchar('object_guid', { length: 36 }).notNull(),
    /** 網域 DNS 名稱(小寫,例 gsmc.com.tw) */
    domain: varchar('domain', { length: 253 }).notNull(),
    /** user / group / computer / organizationalUnit */
    objectClass: varchar('object_class', { length: 24 }).notNull(),
    /** distinguishedName */
    dn: nvarchar('dn', { length: 2048 }).notNull(),
    /** 由 DN 拆出的 OU 路徑(由上到下以 / 分隔;網域根目錄下為空字串) */
    ouPath: nvarchar('ou_path', { length: 1000 }).notNull(),
    /** AD name(保留原始大小寫) */
    name: nvarchar('name', { length: 256 }),
    /** sAMAccountName 正規化為大寫(供與 vpn_session.account 關聯;OU 為 NULL) */
    sam: nvarchar('sam', { length: 256 }),
    /** userPrincipalName(user) */
    upn: nvarchar('upn', { length: 256 }),
    displayName: nvarchar('display_name', { length: 256 }),
    department: nvarchar('department', { length: 256 }),
    title: nvarchar('title', { length: 256 }),
    mail: nvarchar('mail', { length: 256 }),
    description: nvarchar('description', { length: 1024 }),
    /** 位元旗標(§4.3):1=disabled、2=passwordNeverExpires、4=passwordNotRequired */
    flags: smallint('flags').notNull().default(0),
    /** user 最近一次被鎖定時間(UTC);NULL 表示未鎖定或不明(搭配 lockout_known 區分,Q16) */
    lockoutAt: ts('lockout_at'),
    /** user 專用:1=payload 明確送出 lockoutTime(時間或 null=未鎖定)、0=欄位省略(不明,不當未鎖定);非 user 為 NULL */
    lockoutKnown: bit('lockout_known'),
    /** user 帳號到期時間(UTC);永不到期為 NULL */
    accountExpiresAt: ts('account_expires_at'),
    /** user / computer 最後登入時間(約 9–14 天精度) */
    lastLogonAt: ts('last_logon_at'),
    /** user 密碼最後設定時間(0 / 下次登入變更時為 NULL) */
    pwdLastSetAt: ts('pwd_last_set_at'),
    /** group 範圍:builtinLocal / global / domainLocal / universal / unknown */
    groupScope: varchar('group_scope', { length: 20 }),
    /** group 類型:1=安全性群組、0=發布群組 */
    groupSecurity: bit('group_security'),
    /** group managedBy(DN) */
    managedBy: nvarchar('managed_by', { length: 2048 }),
    /** computer dNSHostName */
    dnsHostName: nvarchar('dns_host_name', { length: 256 }),
    /** computer operatingSystem */
    os: nvarchar('os', { length: 256 }),
    /** computer operatingSystemVersion */
    osVersion: nvarchar('os_version', { length: 128 }),
    /** OU gPLink 是否存在 */
    hasGpLink: bit('has_gp_link'),
    /** uSNChanged */
    usnChanged: bigint('usn_changed', { mode: 'number' }),
    /** whenCreated(UTC) */
    createdAt: ts('created_at'),
    /** whenChanged(UTC) */
    changedAt: ts('changed_at'),
    /** 完整快照未再出現時填入(軟刪除);重新出現時清回 NULL */
    deletedAt: ts('deleted_at'),
    /** 最後一次同步寫入時間(UTC) */
    syncedAt: ts('synced_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_ad_object', columns: [t.objectGuid] }),
    index('ix_ad_object_domain_class').on(t.domain, t.objectClass),
    index('ix_ad_object_domain_sam').on(t.domain, t.sam),
    index('ix_ad_object_sam').on(t.sam),
  ],
);

/** AD 群組目前直接成員(巢狀保留原樣,查詢時以遞迴 CTE 展開,深度上限 10) */
export const adGroupMember = netopsSchema.table(
  'ad_group_member',
  {
    groupGuid: varchar('group_guid', { length: 36 }).notNull(),
    memberGuid: varchar('member_guid', { length: 36 }).notNull(),
    syncedAt: ts('synced_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_ad_group_member', columns: [t.groupGuid, t.memberGuid] }),
    foreignKey({ name: 'fk_ad_group_member_group', columns: [t.groupGuid], foreignColumns: [adObject.objectGuid] }),
    foreignKey({ name: 'fk_ad_group_member_member', columns: [t.memberGuid], foreignColumns: [adObject.objectGuid] }),
    index('ix_ad_group_member_member').on(t.memberGuid),
  ],
);

/** AD 物件異動歷史:只 INSERT,netops_app_role 被 DENY UPDATE / DELETE(比照 IR 稽核表) */
export const adObjectChange = netopsSchema.table(
  'ad_object_change',
  {
    id: bigint('id', { mode: 'number' }).identity().notNull(),
    occurredAt: ts('occurred_at').notNull(),
    domain: varchar('domain', { length: 253 }).notNull(),
    objectGuid: varchar('object_guid', { length: 36 }).notNull(),
    objectClass: varchar('object_class', { length: 24 }).notNull(),
    /** create / update / delete / member_add / member_remove */
    changeType: varchar('change_type', { length: 20 }).notNull(),
    /** member_add / member_remove 時記錄成員 object_guid(object_guid 為群組),方便雙向查歷史 */
    relatedGuid: varchar('related_guid', { length: 36 }),
    /** JSON:異動的白名單屬性 { field: { old, new } }(應用層驗證與解析) */
    changes: nvarchar('changes', { length: 'max' }),
    /** 來源:snapshot 或 event:4728 等 */
    source: varchar('source', { length: 30 }).notNull(),
    /** 關聯 ad_sync_run.run_id */
    runId: varchar('run_id', { length: 80 }),
  },
  (t) => [
    primaryKey({ name: 'pk_ad_object_change', columns: [t.id] }),
    index('ix_ad_object_change_obj_at').on(t.objectGuid, t.occurredAt),
    index('ix_ad_object_change_related_at').on(t.relatedGuid, t.occurredAt),
    index('ix_ad_object_change_domain_at').on(t.domain, t.occurredAt),
  ],
);

/** VPN 群組對應與網管備註(§5.3:PA 規則對應由系統自動算,不存手填 IP) */
export const adVpnGroup = netopsSchema.table(
  'ad_vpn_group',
  {
    groupGuid: varchar('group_guid', { length: 36 }).notNull(),
    /** base(VPN 基本權限,例 VPNuse) / access(存取目標) */
    kind: varchar('kind', { length: 16 }).notNull(),
    /** JSON 陣列:對應的 PA 安全規則名稱(由規則快照自動算出) */
    paRules: nvarchar('pa_rules', { length: 'max' }).notNull(),
    /** AD 說明欄與 PA 規則是否一致(NULL=尚未比對或無可比對項目) */
    descMatchesPolicy: bit('desc_matches_policy'),
    /** 網管備註 */
    note: nvarchar('note', { length: 1000 }),
    /** 是否由網管手動指定 kind(避免自動重算覆蓋) */
    isManualKind: bit('is_manual_kind').notNull().default(false),
    updatedAt: ts('updated_at').notNull(),
    updatedByEmp: nvarchar('updated_by_emp', { length: 20 }),
    updatedByName: nvarchar('updated_by_name', { length: 50 }),
    rowVer: rowversion('row_ver').notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_ad_vpn_group', columns: [t.groupGuid] }),
    foreignKey({ name: 'fk_ad_vpn_group_object', columns: [t.groupGuid], foreignColumns: [adObject.objectGuid] }),
  ],
);

/** AD 目錄同步執行紀錄(每次完整快照 / 增量 / 逾時丟棄 / 失敗一筆) */
export const adSyncRun = netopsSchema.table(
  'ad_sync_run',
  {
    /** Agent sync.runId(各段相同,天然冪等鍵) */
    runId: varchar('run_id', { length: 80 }).notNull(),
    domain: varchar('domain', { length: 253 }).notNull(),
    computer: nvarchar('computer', { length: 64 }).notNull(),
    dcDnsHostName: nvarchar('dc_dns_host_name', { length: 256 }),
    invocationId: varchar('invocation_id', { length: 64 }),
    /** full / incremental */
    kind: varchar('kind', { length: 16 }).notNull(),
    snapshotId: varchar('snapshot_id', { length: 80 }),
    usnFrom: bigint('usn_from', { mode: 'number' }),
    highestCommittedUsn: bigint('highest_committed_usn', { mode: 'number' }),
    segmentCount: int('segment_count').notNull(),
    totalObjects: int('total_objects').notNull(),
    upsertedCount: int('upserted_count').notNull().default(0),
    deletedCount: int('deleted_count').notNull().default(0),
    changeCount: int('change_count').notNull().default(0),
    startedAt: ts('started_at').notNull(),
    finishedAt: ts('finished_at').notNull(),
    /** ok / warning(刪除筆數超門檻略過刪除) / discarded(逾時未收齊分段) / failed */
    status: varchar('status', { length: 20 }).notNull(),
    /** 警告或失敗摘要(不印物件內容) */
    message: nvarchar('message', { length: 500 }),
  },
  (t) => [
    primaryKey({ name: 'pk_ad_sync_run', columns: [t.runId] }),
    index('ix_ad_sync_run_domain_started').on(t.domain, t.startedAt),
  ],
);

// ===== Windows 更新 KB 目錄與標記(KB-1a;docs/WINUPDATE-KB-PLAN.md §5、docs/DATABASE.md §6)=====
// 2026-12-11 需求方決定:本次不含 WSUS 與派送(不建 kb_endpoint_state、kb_rollout*、ad_agent_job);
// kb_status_history 只 INSERT,netops_app_role 被 DENY UPDATE / DELETE(比照 ad_object_change)。

/** KB 主檔(MSRC 與 SmartIT 出現過的 KB) */
export const kbItem = netopsSchema.table(
  'kb_item',
  {
    /** KB 編號(大寫,例 KB5071959),主鍵 */
    kb: varchar('kb', { length: 16 }).notNull(),
    /** 標題 */
    title: nvarchar('title', { length: 300 }).notNull(),
    /** 分類:os-quality / os-feature / security / dotnet / office / defender / other */
    category: varchar('category', { length: 32 }).notNull(),
    /** 是否為 Windows 累積更新(LCU;供 Q11 新 LCU 自動進觀察中) */
    isLcu: bit('is_lcu').notNull().default(false),
    /** 微軟發布日(YYYY-MM-DD;SmartIT 僅見安裝紀錄時可為 NULL) */
    publishedAt: date('published_at', { mode: 'string' }),
    /** JSON 陣列:適用微軟產品名稱清單(應用層解析,SQL Server 2012 不使用 JSON 函式) */
    products: nvarchar('products', { length: 'max' }).notNull(),
    /** JSON 陣列:此 KB 取代的舊 KB 編號(有資料才填,否則 NULL) */
    supersedes: nvarchar('supersedes', { length: 1000 }),
    /** JSON 陣列:取代此 KB 的新 KB 編號(有資料才填,否則 NULL) */
    supersededBy: nvarchar('superseded_by', { length: 1000 }),
    /** 修補的 CVE 數 */
    cveCount: int('cve_count').notNull().default(0),
    /** JSON 陣列:CVE 摘要 [{ cve, severity, title? }](有資料才填) */
    cves: nvarchar('cves', { length: 'max' }),
    /** 最高嚴重度:critical / important / moderate / low;無 CVE 時為 NULL */
    maxSeverity: varchar('max_severity', { length: 16 }),
    /** 微軟官方說明連結(經 safeMsUrl 驗證為 https://*.microsoft.com) */
    infoUrl: nvarchar('info_url', { length: 500 }),
    /** 來源:msrc / smartit / msrc+smartit */
    source: varchar('source', { length: 24 }).notNull(),
    /** MSRC 月份識別碼(例 2026-Dec;僅 SmartIT 來源時為 NULL) */
    releaseId: varchar('release_id', { length: 20 }),
    /** 最後更新時間(UTC) */
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_kb_item', columns: [t.kb] }),
    index('ix_kb_item_published').on(t.publishedAt, t.kb),
    index('ix_kb_item_category_severity').on(t.category, t.maxSeverity),
  ],
);

/** KB 公司狀態(每支 KB 一筆,以 row_ver 樂觀鎖防覆蓋) */
export const kbStatus = netopsSchema.table(
  'kb_status',
  {
    kb: varchar('kb', { length: 16 }).notNull(),
    /** new / observing / approved / paused / recalled / not-applicable / superseded */
    status: varchar('status', { length: 24 }).notNull(),
    /** 原因或備註(paused 時必填) */
    reason: nvarchar('reason', { length: 500 }),
    /** 有效到哪天(YYYY-MM-DD,選填) */
    until: date('until', { mode: 'string' }),
    /** 關聯事件單單號(例 INC-2026-0001,選填) */
    incidentId: varchar('incident_id', { length: 20 }),
    updatedAt: ts('updated_at').notNull(),
    /** 操作者工號(系統自動寫 system) */
    updatedByEmp: nvarchar('updated_by_emp', { length: 20 }).notNull(),
    /** 操作者姓名(系統自動寫 系統自動) */
    updatedByName: nvarchar('updated_by_name', { length: 50 }).notNull(),
    rowVer: rowversion('row_ver').notNull(),
  },
  (t) => [
    primaryKey({ name: 'pk_kb_status', columns: [t.kb] }),
    foreignKey({ name: 'fk_kb_status_item', columns: [t.kb], foreignColumns: [kbItem.kb] }),
    index('ix_kb_status_status').on(t.status, t.updatedAt),
  ],
);

/** KB 公司狀態異動歷程:只 INSERT,netops_app_role 被 DENY UPDATE / DELETE(比照 ad_object_change) */
export const kbStatusHistory = netopsSchema.table(
  'kb_status_history',
  {
    id: bigint('id', { mode: 'number' }).identity().notNull(),
    kb: varchar('kb', { length: 16 }).notNull(),
    /** 變更前狀態(初始自動建立時為 NULL) */
    fromStatus: varchar('from_status', { length: 24 }),
    /** 變更後狀態 */
    toStatus: varchar('to_status', { length: 24 }).notNull(),
    reason: nvarchar('reason', { length: 500 }),
    until: date('until', { mode: 'string' }),
    incidentId: varchar('incident_id', { length: 20 }),
    byEmp: nvarchar('by_emp', { length: 20 }).notNull(),
    byName: nvarchar('by_name', { length: 50 }).notNull(),
    at: ts('at').notNull(),
    /** JSON 補充資訊(選填) */
    meta: nvarchar('meta', { length: 'max' }),
  },
  (t) => [
    primaryKey({ name: 'pk_kb_status_history', columns: [t.id] }),
    foreignKey({ name: 'fk_kb_status_history_item', columns: [t.kb], foreignColumns: [kbItem.kb] }),
    index('ix_kb_status_history_kb_at').on(t.kb, t.at),
  ],
);
