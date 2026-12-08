/**
 * SmartIT 端點稽核唯讀查詢(P7 / P8 / P9;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §4):
 *   - 只查需要的欄位;SQL 是程式內常數,條件一律參數化;與端點模組共用唯讀帳號 netops_reader
 *   - 日誌表分 current(近 30 天)與 _history(更早):僅在 includeHistory=true 時 UNION ALL,兩半皆帶日期條件
 *   - P8(K2 需求方決定):外傳檔案查詢只 SELECT 彙總需要的欄位(日期、電腦、帳號、通道、筆數、大小),
 *     嚴禁 SELECT trans_file、url_address、filepath、filebakpath、視窗標題等內容欄位
 *   - P7 USB 嚴禁查詢 violation_log(已 1 年多無新資料)
 */
import sql from 'mssql';
import type { NanaPerson } from '../../modules/ip-names/smartit.js';
import { createSmartItQuery, fetchNanaPeople, type SmartItDbConfig } from './smartit.js';
import { escapeLike, type AuditDateRange } from '../../modules/endpoints/audit-utils.js';

export interface SmartItUsbRow {
  serial: string;
  computerName: string | null;
  userId: string | null;
  lastUserId: string | null;
  auditDate: string | null;
  auditTime: string | null;
  changeType: string;
  deviceName: string | null;
  volSerial: string | null;
  denyExternal: string | null;
}

export interface SmartItUsbResult {
  cards: { insertCount: number; computerCount: number; portableCount: number };
  total: number;
  rows: SmartItUsbRow[];
  topComputers: { serial: string; computerName: string; count: number }[];
  topUsers: { userId: string; count: number }[];
  people: NanaPerson[];
}

export interface SmartItSoftwareChangeRow {
  serial: string;
  computerName: string | null;
  userId: string | null;
  lastUserId: string | null;
  changeDate: string | null;
  changeTime: string | null;
  changeType: string;
  softwareName: string | null;
  publisher: string | null;
}

export interface SmartItSoftwareChangeResult {
  cards: { addCount: number; removeCount: number; computerCount: number };
  total: number;
  rows: SmartItSoftwareChangeRow[];
  topInstalledRaw: { softwareName: string; count: number }[];
  people: NanaPerson[];
}

/** P8: SQL 內 GROUP BY 後的單日 × 電腦 × 使用者 × 通道彙總列(絕無檔名、網址、路徑) */
export interface SmartItUploadAggRow {
  day: string;
  serial: string;
  computerName: string | null;
  userId: string | null;
  lastUserId: string | null;
  source: 'im' | 'web';
  channel: string;
  count: number;
  bytes: number;
}

export interface SmartItUploadAggResult {
  rows: SmartItUploadAggRow[];
  people: NanaPerson[];
}

export interface SmartItAuthorizedSoftwareRow {
  key: string;
  name: string;
  authorizeType: string | null;
  licenseCount: number | null;
  installedPcs: number;
  assignedLicenses: number;
}

export interface SmartItUncategorizedSoftwareRow {
  softwareName: string;
  publisher: string | null;
  installedPcs: number;
}

export interface SmartItLicenseSnapshot {
  authorized: SmartItAuthorizedSoftwareRow[];
  uncategorized: SmartItUncategorizedSoftwareRow[];
}

export interface SmartItSoftwareComputerRow {
  serial: string;
  computerName: string | null;
  ip: string | null;
  userId: string | null;
  lastUserId: string | null;
  softwareName: string | null;
  version: string | null;
  installDate: string | null;
}

export interface SmartItAuditSource {
  usb(opts: { range: AuditDateRange; changeType?: string; q?: string; page: number; pageSize: number; forExport?: boolean }): Promise<SmartItUsbResult>;
  softwareChanges(opts: { range: AuditDateRange; changeType?: string; q?: string; page: number; pageSize: number; forExport?: boolean }): Promise<SmartItSoftwareChangeResult>;
  uploads(opts: { range: AuditDateRange }): Promise<SmartItUploadAggResult>;
  licenseSnapshot(): Promise<SmartItLicenseSnapshot>;
  softwareComputers(opts: { kind: 'authorized' | 'uncategorized'; key: string }): Promise<{ rows: SmartItSoftwareComputerRow[]; people: NanaPerson[] }>;
}

export const MAX_AUDIT_EXPORT_ROWS = 10_000;
const MAX_EXPORT_ROWS = MAX_AUDIT_EXPORT_ROWS;

const USB_TYPE_CLAUSE = `change_type IN (N'USB ADD', N'USB Remove', N'Portable ADD', N'Portable Remove', N'Portable Initial')`;
const SW_TYPE_CLAUSE = `change_type IN (N'SOFTWARE_CHANGE_TYPE_ADD', N'SOFTWARE_CHANGE_TYPE_REMOVE')`;

/** P7 USB / 周邊: current 與 current+history CTE 來源常數 */
const USB_SRC_CURRENT = `SELECT CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, audit_date, audit_time, change_type, devicename, volserial
FROM dbo.system_change
WHERE audit_date >= @from8 AND audit_date <= @to8 AND ${USB_TYPE_CLAUSE}`;

const USB_SRC_WITH_HISTORY = `${USB_SRC_CURRENT}
UNION ALL
SELECT CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, audit_date, audit_time, change_type, devicename, volserial
FROM dbo.system_change_history
WHERE audit_date >= @from8 AND audit_date <= @to8 AND ${USB_TYPE_CLAUSE}`;

const USB_SUMMARY_SQL = (withHistory: boolean) => `WITH src AS (${withHistory ? USB_SRC_WITH_HISTORY : USB_SRC_CURRENT})
SELECT
  SUM(CASE WHEN change_type IN (N'USB ADD', N'Portable ADD') THEN 1 ELSE 0 END) AS insert_count,
  COUNT(DISTINCT smartit_serial) AS computer_count,
  SUM(CASE WHEN change_type LIKE N'Portable%' THEN 1 ELSE 0 END) AS portable_count,
  COUNT(*) AS total_rows
FROM src
WHERE (@changeType = N'' OR change_type = @changeType)
  AND (@kw = N'' OR computername LIKE @kw ESCAPE N'\\' OR devicename LIKE @kw ESCAPE N'\\' OR userid LIKE @kw ESCAPE N'\\')`;

const USB_LIST_SQL = (withHistory: boolean, forExport: boolean) => `WITH src AS (${withHistory ? USB_SRC_WITH_HISTORY : USB_SRC_CURRENT})
SELECT ${forExport ? `TOP (${MAX_EXPORT_ROWS + 1})` : ''}
  c.smartit_serial AS serial,
  COALESCE(s.computername, c.computername) AS computername,
  COALESCE(NULLIF(c.userid, N''), s.userid) AS userid,
  s.last_userid,
  c.audit_date,
  c.audit_time,
  c.change_type,
  c.devicename,
  c.volserial,
  pol.deny_external
FROM src c
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = c.smartit_serial
OUTER APPLY (
  SELECT TOP 1 p.deny_external
  FROM dbo.policy_apply pa
  JOIN dbo.policy p ON p.serial = pa.policy_key
  WHERE CAST(pa.item_key AS NVARCHAR(100)) = c.smartit_serial AND pa.deny_setting_type = 0
) pol
WHERE (@changeType = N'' OR c.change_type = @changeType)
  AND (@kw = N'' OR COALESCE(s.computername, c.computername) LIKE @kw ESCAPE N'\\' OR c.devicename LIKE @kw ESCAPE N'\\' OR COALESCE(NULLIF(c.userid, N''), s.userid) LIKE @kw ESCAPE N'\\')
ORDER BY c.audit_date DESC, c.audit_time DESC, c.smartit_serial ASC, c.change_type ASC, c.devicename ASC, c.volserial ASC
${forExport ? '' : 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY'}`;

const USB_TOP_COMPUTERS_SQL = (withHistory: boolean) => `WITH src AS (${withHistory ? USB_SRC_WITH_HISTORY : USB_SRC_CURRENT})
SELECT TOP 20
  c.smartit_serial AS serial,
  MAX(COALESCE(s.computername, c.computername)) AS computername,
  COUNT(*) AS cnt
FROM src c
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = c.smartit_serial
GROUP BY c.smartit_serial
ORDER BY cnt DESC`;

const USB_TOP_USERS_SQL = (withHistory: boolean) => `WITH src AS (${withHistory ? USB_SRC_WITH_HISTORY : USB_SRC_CURRENT})
SELECT TOP 20
  CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(c.userid, N'')))) IN (N'', N'SYSTEM') THEN ISNULL(NULLIF(s.last_userid, N''), N'(未知)') ELSE c.userid END AS eff_user,
  COUNT(*) AS cnt
FROM src c
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = c.smartit_serial
GROUP BY CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(c.userid, N'')))) IN (N'', N'SYSTEM') THEN ISNULL(NULLIF(s.last_userid, N''), N'(未知)') ELSE c.userid END
ORDER BY cnt DESC`;

/** P7 軟體異動 */
const SW_SRC_CURRENT = `SELECT CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, change_date, change_time, change_type, software_name, publisher
FROM dbo.software_change
WHERE change_date >= @from8 AND change_date <= @to8 AND ${SW_TYPE_CLAUSE}`;

const SW_SRC_WITH_HISTORY = `${SW_SRC_CURRENT}
UNION ALL
SELECT CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, change_date, change_time, change_type, software_name, publisher
FROM dbo.software_change_history
WHERE change_date >= @from8 AND change_date <= @to8 AND ${SW_TYPE_CLAUSE}`;

const SW_SUMMARY_SQL = (withHistory: boolean) => `WITH src AS (${withHistory ? SW_SRC_WITH_HISTORY : SW_SRC_CURRENT})
SELECT
  SUM(CASE WHEN change_type = N'SOFTWARE_CHANGE_TYPE_ADD' THEN 1 ELSE 0 END) AS add_count,
  SUM(CASE WHEN change_type = N'SOFTWARE_CHANGE_TYPE_REMOVE' THEN 1 ELSE 0 END) AS remove_count,
  COUNT(DISTINCT smartit_serial) AS computer_count,
  COUNT(*) AS total_rows
FROM src
WHERE (@changeType = N'' OR change_type = @changeType)
  AND (@kw = N'' OR software_name LIKE @kw ESCAPE N'\\' OR publisher LIKE @kw ESCAPE N'\\' OR computername LIKE @kw ESCAPE N'\\')`;

const SW_LIST_SQL = (withHistory: boolean, forExport: boolean) => `WITH src AS (${withHistory ? SW_SRC_WITH_HISTORY : SW_SRC_CURRENT})
SELECT ${forExport ? `TOP (${MAX_EXPORT_ROWS + 1})` : ''}
  c.smartit_serial AS serial,
  COALESCE(s.computername, c.computername) AS computername,
  COALESCE(NULLIF(c.userid, N''), s.userid) AS userid,
  s.last_userid,
  c.change_date,
  c.change_time,
  c.change_type,
  c.software_name,
  c.publisher
FROM src c
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = c.smartit_serial
WHERE (@changeType = N'' OR c.change_type = @changeType)
  AND (@kw = N'' OR c.software_name LIKE @kw ESCAPE N'\\' OR c.publisher LIKE @kw ESCAPE N'\\' OR COALESCE(s.computername, c.computername) LIKE @kw ESCAPE N'\\')
ORDER BY c.change_date DESC, c.change_time DESC, c.smartit_serial ASC, c.change_type ASC, c.software_name ASC
${forExport ? '' : 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY'}`;

/** M1: 不做 TOP 200 預先截斷，由 SQL 完整聚合所有軟體名稱後再由 Node 去尾端版本號合併 Top 20，避免多版本軟體排名失真 */
const SW_TOP_INSTALLED_SQL = (withHistory: boolean) => `WITH src AS (${withHistory ? SW_SRC_WITH_HISTORY : SW_SRC_CURRENT})
SELECT
  software_name,
  COUNT(*) AS cnt
FROM src
WHERE change_type = N'SOFTWARE_CHANGE_TYPE_ADD' AND software_name IS NOT NULL AND LTRIM(RTRIM(software_name)) <> N''
GROUP BY software_name
ORDER BY cnt DESC`;

/** 供單元測試檢查 P7 SQL 排序鍵、匯出上限(TOP MAX+1)、UNION ALL 雙邊日期與 Top 20 完整聚合 */
export const P7_AUDIT_SQL_CONSTANTS = {
  usbSrcWithHistory: USB_SRC_WITH_HISTORY,
  usbListPage: USB_LIST_SQL(false, false),
  usbListExport: USB_LIST_SQL(true, true),
  swSrcWithHistory: SW_SRC_WITH_HISTORY,
  swListPage: SW_LIST_SQL(false, false),
  swListExport: SW_LIST_SQL(true, true),
  swTopInstalled: SW_TOP_INSTALLED_SQL(true),
} as const;

/**
 * P8 外傳檔案統計(K2 嚴格遵守:只 SELECT 彙總需要的欄位,絕不 SELECT 檔名 / 網址 / 路徑 / 視窗標題)。
 * 導出 P8_UPLOAD_SQL_CONSTANTS 供單元測試進行字串斷言。
 */
const P8_IM_CURRENT_SQL = `SELECT
  LEFT(l.audit_date, 8) AS day8,
  CAST(l.smartit_serial AS NVARCHAR(100)) AS serial,
  MAX(COALESCE(s.computername, l.computer_name)) AS computername,
  COALESCE(NULLIF(l.userid, N''), s.userid) AS userid,
  MAX(s.last_userid) AS last_userid,
  ISNULL(NULLIF(LTRIM(RTRIM(l.imname)), N''), N'(未知IM)') AS channel,
  COUNT(*) AS cnt,
  SUM(CAST(ISNULL(l.filesize, 0) AS BIGINT)) AS total_bytes
FROM dbo.im_trans_log l
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = CAST(l.smartit_serial AS NVARCHAR(100))
WHERE l.trans_action = N'upload' AND l.audit_date >= @from8 AND l.audit_date <= @to8
GROUP BY LEFT(l.audit_date, 8), CAST(l.smartit_serial AS NVARCHAR(100)), COALESCE(NULLIF(l.userid, N''), s.userid), ISNULL(NULLIF(LTRIM(RTRIM(l.imname)), N''), N'(未知IM)')`;

const P8_IM_WITH_HISTORY_SQL = `WITH src AS (
  SELECT LEFT(audit_date, 8) AS day8, CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, imname, filesize
  FROM dbo.im_trans_log
  WHERE trans_action = N'upload' AND audit_date >= @from8 AND audit_date <= @to8
  UNION ALL
  SELECT LEFT(audit_date, 8) AS day8, CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, imname, filesize
  FROM dbo.im_trans_log_history
  WHERE trans_action = N'upload' AND audit_date >= @from8 AND audit_date <= @to8
)
SELECT
  l.day8,
  l.smartit_serial AS serial,
  MAX(COALESCE(s.computername, l.computername)) AS computername,
  COALESCE(NULLIF(l.userid, N''), s.userid) AS userid,
  MAX(s.last_userid) AS last_userid,
  ISNULL(NULLIF(LTRIM(RTRIM(l.imname)), N''), N'(未知IM)') AS channel,
  COUNT(*) AS cnt,
  SUM(CAST(ISNULL(l.filesize, 0) AS BIGINT)) AS total_bytes
FROM src l
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = l.smartit_serial
GROUP BY l.day8, l.smartit_serial, COALESCE(NULLIF(l.userid, N''), s.userid), ISNULL(NULLIF(LTRIM(RTRIM(l.imname)), N''), N'(未知IM)')`;

const P8_WEB_CURRENT_SQL = `SELECT
  LEFT(l.audit_date, 8) AS day8,
  CAST(l.smartit_serial AS NVARCHAR(100)) AS serial,
  MAX(COALESCE(s.computername, l.computer_name)) AS computername,
  COALESCE(NULLIF(l.userid, N''), s.userid) AS userid,
  MAX(s.last_userid) AS last_userid,
  ISNULL(NULLIF(LTRIM(RTRIM(l.browser)), N''), N'(未知瀏覽器)') AS channel,
  COUNT(*) AS cnt,
  SUM(CAST(ISNULL(l.filesize, 0) AS BIGINT)) AS total_bytes
FROM dbo.web_upload_backup_log l
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = CAST(l.smartit_serial AS NVARCHAR(100))
WHERE l.audit_date >= @from17 AND l.audit_date <= @to17
GROUP BY LEFT(l.audit_date, 8), CAST(l.smartit_serial AS NVARCHAR(100)), COALESCE(NULLIF(l.userid, N''), s.userid), ISNULL(NULLIF(LTRIM(RTRIM(l.browser)), N''), N'(未知瀏覽器)')`;

const P8_WEB_WITH_HISTORY_SQL = `WITH src AS (
  SELECT LEFT(audit_date, 8) AS day8, CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, browser, filesize
  FROM dbo.web_upload_backup_log
  WHERE audit_date >= @from17 AND audit_date <= @to17
  UNION ALL
  SELECT LEFT(audit_date, 8) AS day8, CAST(smartit_serial AS NVARCHAR(100)) AS smartit_serial, computer_name AS computername, userid, browser, filesize
  FROM dbo.web_upload_backup_log_history
  WHERE audit_date >= @from17 AND audit_date <= @to17
)
SELECT
  l.day8,
  l.smartit_serial AS serial,
  MAX(COALESCE(s.computername, l.computername)) AS computername,
  COALESCE(NULLIF(l.userid, N''), s.userid) AS userid,
  MAX(s.last_userid) AS last_userid,
  ISNULL(NULLIF(LTRIM(RTRIM(l.browser)), N''), N'(未知瀏覽器)') AS channel,
  COUNT(*) AS cnt,
  SUM(CAST(ISNULL(l.filesize, 0) AS BIGINT)) AS total_bytes
FROM src l
LEFT JOIN dbo.smartit s ON CAST(s.serial AS NVARCHAR(100)) = l.smartit_serial
GROUP BY l.day8, l.smartit_serial, COALESCE(NULLIF(l.userid, N''), s.userid), ISNULL(NULLIF(LTRIM(RTRIM(l.browser)), N''), N'(未知瀏覽器)')`;

export const P8_UPLOAD_SQL_CONSTANTS = {
  imCurrent: P8_IM_CURRENT_SQL,
  imWithHistory: P8_IM_WITH_HISTORY_SQL,
  webCurrent: P8_WEB_CURRENT_SQL,
  webWithHistory: P8_WEB_WITH_HISTORY_SQL,
} as const;

/** P9 軟體授權:已歸類(virtual_software)與未歸類(software 未對到 virtual_software_mapping) */
const P9_AUTHORIZED_SQL = `SELECT
  CAST(vs.virtual_software_key AS NVARCHAR(100)) AS vs_key,
  vs.virtual_software_name AS vs_name,
  vs.authorize_type,
  vs.softwareLicense_count AS license_count,
  ISNULL(inst.installed_pcs, 0) AS installed_pcs,
  ISNULL(lic.assigned_licenses, 0) AS assigned_licenses
FROM dbo.virtual_software vs
LEFT JOIN (
  SELECT vm.virtual_software_key, COUNT(DISTINCT sw.smartit_serial) AS installed_pcs
  FROM dbo.virtual_software_mapping vm
  JOIN dbo.software sw ON sw.software = vm.software_name
  JOIN dbo.smartit s ON s.serial = sw.smartit_serial AND s.isdelete = 0
  GROUP BY vm.virtual_software_key
) inst ON inst.virtual_software_key = vs.virtual_software_key
LEFT JOIN (
  SELECT vl.virtual_software_key, COUNT(DISTINCT vl.smartit_serial) AS assigned_licenses
  FROM dbo.virtual_software_license vl
  JOIN dbo.smartit s ON s.serial = vl.smartit_serial AND s.isdelete = 0
  GROUP BY vl.virtual_software_key
) lic ON lic.virtual_software_key = vs.virtual_software_key
ORDER BY installed_pcs DESC, vs.virtual_software_name ASC`;

const P9_UNCATEGORIZED_SQL = `SELECT
  sw.software AS software_name,
  MAX(sw.publisher) AS publisher,
  COUNT(DISTINCT sw.smartit_serial) AS installed_pcs
FROM dbo.software sw
JOIN dbo.smartit s ON s.serial = sw.smartit_serial AND s.isdelete = 0
LEFT JOIN dbo.virtual_software_mapping vm ON vm.software_name = sw.software
WHERE vm.software_name IS NULL AND sw.software IS NOT NULL AND LTRIM(RTRIM(sw.software)) <> N''
GROUP BY sw.software
ORDER BY installed_pcs DESC, sw.software ASC`;

const P9_AUTHORIZED_COMPUTERS_SQL = `SELECT TOP 2000
  CAST(s.serial AS NVARCHAR(100)) AS serial,
  s.computername,
  CAST(s.ip AS NVARCHAR(200)) AS ip,
  s.userid,
  s.last_userid,
  sw.software AS software_name,
  sw.version,
  sw.installdate
FROM dbo.virtual_software_mapping vm
JOIN dbo.software sw ON sw.software = vm.software_name
JOIN dbo.smartit s ON s.serial = sw.smartit_serial AND s.isdelete = 0
WHERE CAST(vm.virtual_software_key AS NVARCHAR(100)) = @key
ORDER BY s.computername ASC`;

const P9_UNCATEGORIZED_COMPUTERS_SQL = `SELECT TOP 2000
  CAST(s.serial AS NVARCHAR(100)) AS serial,
  s.computername,
  CAST(s.ip AS NVARCHAR(200)) AS ip,
  s.userid,
  s.last_userid,
  sw.software AS software_name,
  sw.version,
  sw.installdate
FROM dbo.software sw
JOIN dbo.smartit s ON s.serial = sw.smartit_serial AND s.isdelete = 0
WHERE sw.software = @key
ORDER BY s.computername ASC`;

const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function effectiveUserId(userId: string | null, lastUserId: string | null): string | null {
  if (userId && userId.trim().toUpperCase() !== 'SYSTEM') return userId;
  return lastUserId ?? userId;
}

export function createSmartItAuditSource(cfg: SmartItDbConfig): SmartItAuditSource {
  const query = createSmartItQuery(cfg);
  const db = cfg.smartitDb;

  return {
    async usb({ range, changeType = '', q = '', page, pageSize, forExport = false }) {
      const kw = q.trim() ? `%${escapeLike(q.trim())}%` : '';
      const offset = (page - 1) * pageSize;
      const bindCommon = (r: sql.Request) => {
        r.input('from8', sql.VarChar(8), range.fromYmd8);
        r.input('to8', sql.VarChar(8), range.toYmd8);
        r.input('changeType', sql.NVarChar(50), changeType);
        r.input('kw', sql.NVarChar(220), kw);
        return r;
      };
      const [sumRaw, listRaw, topPcRaw, topUserRaw] = await Promise.all([
        query<Record<string, unknown>>(db, (r) => bindCommon(r).query(USB_SUMMARY_SQL(range.includeHistory))),
        query<Record<string, unknown>>(db, (r) => {
          bindCommon(r);
          if (!forExport) {
            r.input('offset', sql.Int, offset);
            r.input('limit', sql.Int, pageSize);
          }
          return r.query(USB_LIST_SQL(range.includeHistory, forExport));
        }),
        forExport
          ? Promise.resolve([] as Record<string, unknown>[])
          : query<Record<string, unknown>>(db, (r) => {
              r.input('from8', sql.VarChar(8), range.fromYmd8);
              r.input('to8', sql.VarChar(8), range.toYmd8);
              return r.query(USB_TOP_COMPUTERS_SQL(range.includeHistory));
            }),
        forExport
          ? Promise.resolve([] as Record<string, unknown>[])
          : query<Record<string, unknown>>(db, (r) => {
              r.input('from8', sql.VarChar(8), range.fromYmd8);
              r.input('to8', sql.VarChar(8), range.toYmd8);
              return r.query(USB_TOP_USERS_SQL(range.includeHistory));
            }),
      ]);

      const rows: SmartItUsbRow[] = listRaw.map((x) => ({
        serial: String(x.serial ?? ''),
        computerName: text(x.computername),
        userId: text(x.userid),
        lastUserId: text(x.last_userid),
        auditDate: text(x.audit_date),
        auditTime: text(x.audit_time),
        changeType: String(x.change_type ?? ''),
        deviceName: text(x.devicename),
        volSerial: text(x.volserial),
        denyExternal: text(x.deny_external),
      }));
      const topUsers = topUserRaw.map((x) => ({ userId: String(x.eff_user ?? '(未知)'), count: num(x.cnt) }));
      const userIds = [
        ...rows.map((r) => effectiveUserId(r.userId, r.lastUserId)),
        ...topUsers.map((u) => u.userId),
      ];
      const people = await fetchNanaPeople(query, cfg.nanaDb, userIds);
      const s0 = sumRaw[0] ?? {};
      return {
        cards: {
          insertCount: num(s0.insert_count),
          computerCount: num(s0.computer_count),
          portableCount: num(s0.portable_count),
        },
        total: num(s0.total_rows),
        rows,
        topComputers: topPcRaw.map((x) => ({
          serial: String(x.serial ?? ''),
          computerName: text(x.computername) ?? '(未知電腦)',
          count: num(x.cnt),
        })),
        topUsers,
        people,
      };
    },

    async softwareChanges({ range, changeType = '', q = '', page, pageSize, forExport = false }) {
      const kw = q.trim() ? `%${escapeLike(q.trim())}%` : '';
      const offset = (page - 1) * pageSize;
      const bindCommon = (r: sql.Request) => {
        r.input('from8', sql.VarChar(8), range.fromYmd8);
        r.input('to8', sql.VarChar(8), range.toYmd8);
        r.input('changeType', sql.NVarChar(50), changeType);
        r.input('kw', sql.NVarChar(220), kw);
        return r;
      };
      const [sumRaw, listRaw, topRaw] = await Promise.all([
        query<Record<string, unknown>>(db, (r) => bindCommon(r).query(SW_SUMMARY_SQL(range.includeHistory))),
        query<Record<string, unknown>>(db, (r) => {
          bindCommon(r);
          if (!forExport) {
            r.input('offset', sql.Int, offset);
            r.input('limit', sql.Int, pageSize);
          }
          return r.query(SW_LIST_SQL(range.includeHistory, forExport));
        }),
        forExport
          ? Promise.resolve([] as Record<string, unknown>[])
          : query<Record<string, unknown>>(db, (r) => {
              r.input('from8', sql.VarChar(8), range.fromYmd8);
              r.input('to8', sql.VarChar(8), range.toYmd8);
              return r.query(SW_TOP_INSTALLED_SQL(range.includeHistory));
            }),
      ]);
      const rows: SmartItSoftwareChangeRow[] = listRaw.map((x) => ({
        serial: String(x.serial ?? ''),
        computerName: text(x.computername),
        userId: text(x.userid),
        lastUserId: text(x.last_userid),
        changeDate: text(x.change_date),
        changeTime: text(x.change_time),
        changeType: String(x.change_type ?? ''),
        softwareName: text(x.software_name),
        publisher: text(x.publisher),
      }));
      const people = await fetchNanaPeople(
        query,
        cfg.nanaDb,
        rows.map((r) => effectiveUserId(r.userId, r.lastUserId)),
      );
      const s0 = sumRaw[0] ?? {};
      return {
        cards: {
          addCount: num(s0.add_count),
          removeCount: num(s0.remove_count),
          computerCount: num(s0.computer_count),
        },
        total: num(s0.total_rows),
        rows,
        topInstalledRaw: topRaw.map((x) => ({ softwareName: String(x.software_name ?? ''), count: num(x.cnt) })),
        people,
      };
    },

    async uploads({ range }) {
      const imSql = range.includeHistory ? P8_UPLOAD_SQL_CONSTANTS.imWithHistory : P8_UPLOAD_SQL_CONSTANTS.imCurrent;
      const webSql = range.includeHistory ? P8_UPLOAD_SQL_CONSTANTS.webWithHistory : P8_UPLOAD_SQL_CONSTANTS.webCurrent;
      const [imRaw, webRaw] = await Promise.all([
        query<Record<string, unknown>>(db, (r) => {
          r.input('from8', sql.VarChar(8), range.fromYmd8);
          r.input('to8', sql.VarChar(8), range.toYmd8);
          return r.query(imSql);
        }),
        query<Record<string, unknown>>(db, (r) => {
          r.input('from17', sql.VarChar(17), range.from17);
          r.input('to17', sql.VarChar(17), range.to17);
          return r.query(webSql);
        }),
      ]);

      const toAgg = (source: 'im' | 'web') => (x: Record<string, unknown>): SmartItUploadAggRow => ({
        day: String(x.day8 ?? ''),
        serial: String(x.serial ?? ''),
        computerName: text(x.computername),
        userId: text(x.userid),
        lastUserId: text(x.last_userid),
        source,
        channel: String(x.channel ?? ''),
        count: num(x.cnt),
        bytes: num(x.total_bytes),
      });
      const rows = [...imRaw.map(toAgg('im')), ...webRaw.map(toAgg('web'))];
      const people = await fetchNanaPeople(
        query,
        cfg.nanaDb,
        rows.map((r) => effectiveUserId(r.userId, r.lastUserId)),
      );
      return { rows, people };
    },

    async licenseSnapshot() {
      const [authRaw, uncatRaw] = await Promise.all([
        query<Record<string, unknown>>(db, (r) => r.query(P9_AUTHORIZED_SQL)),
        query<Record<string, unknown>>(db, (r) => r.query(P9_UNCATEGORIZED_SQL)),
      ]);
      return {
        authorized: authRaw.map((x) => ({
          key: String(x.vs_key ?? ''),
          name: text(x.vs_name) ?? '(未命名軟體)',
          authorizeType: text(x.authorize_type),
          licenseCount: numOrNull(x.license_count),
          installedPcs: num(x.installed_pcs),
          assignedLicenses: num(x.assigned_licenses),
        })),
        uncategorized: uncatRaw.map((x) => ({
          softwareName: text(x.software_name) ?? '(未命名軟體)',
          publisher: text(x.publisher),
          installedPcs: num(x.installed_pcs),
        })),
      };
    },

    async softwareComputers({ kind, key }) {
      const qSql = kind === 'authorized' ? P9_AUTHORIZED_COMPUTERS_SQL : P9_UNCATEGORIZED_COMPUTERS_SQL;
      const raw = await query<Record<string, unknown>>(db, (r) => {
        r.input('key', sql.NVarChar(300), key);
        return r.query(qSql);
      });
      const rows: SmartItSoftwareComputerRow[] = raw.map((x) => ({
        serial: String(x.serial ?? ''),
        computerName: text(x.computername),
        ip: text(x.ip),
        userId: text(x.userid),
        lastUserId: text(x.last_userid),
        softwareName: text(x.software_name),
        version: text(x.version),
        installDate: text(x.installdate),
      }));
      const people = await fetchNanaPeople(
        query,
        cfg.nanaDb,
        rows.map((r) => effectiveUserId(r.userId, r.lastUserId)),
      );
      return { rows, people };
    },
  };
}
