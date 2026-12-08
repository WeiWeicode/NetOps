/**
 * SmartIT 端點資料唯讀查詢(SI-1;docs/SMARTIT-PLAN.md §4):與 IP 對照表比對同一個唯讀帳號 netops_reader、同一組連線設定。
 *   - 只查需要的欄位;SQL 是程式內常數,條件一律用參數;每次查詢開一條連線、查完就關
 *   - 主表 dbo.smartit(一台電腦一列,isdelete = 0 才算在用);明細表以 smartit_serial 對主表 serial(SmartIT 已宣告 FK)
 *   - Windows 更新:dbo.hotfix(已安裝更新清單)、dbo.hotfixlog(Windows Update 安裝紀錄,SmartIT 每天更新)
 *   - Agent 狀態:dbo.agent_status(last_check_time yyyyMMddHHmmss)
 * 個資(使用者帳號、姓名、部門)不寫日誌。
 */
import sql from 'mssql';
import type { NanaPerson } from '../../modules/ip-names/smartit.js';
import { createSmartItQuery, fetchNanaPeople, SmartItDbError, type SmartItDbConfig } from './smartit.js';

/** 主表一列(只取需要的欄位;數值為 SmartIT 原單位:記憶體、硬碟 MB) */
export interface SmartItComputerRow {
  serial: string;
  computerName: string | null;
  userId: string | null;
  lastUserId: string | null;
  ip: string | null;
  mac: string | null;
  domain: string | null;
  os: string | null;
  osDisplayVersion: string | null;
  osBuild: string | null;
  cpu: string | null;
  cpuCores: number | null;
  memoryMb: number | null;
  diskMb: number | null;
  diskFreeMb: number | null;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  /** yyyyMMddHHmmss(fff) 台灣時間 */
  lastBoot: string | null;
  /** P10: BIOS 日期(MM/dd/yyyy) */
  biosDate?: string | null;
  /** 完整盤點時間 yyyyMMddHHmmss */
  auditDate: string | null;
  firstSeen: string | null;
  agentVersion: string | null;
  policyName: string | null;
  /** Y / N(SCHEMA-ASSETS.md §4.6;P6 政策套用開關) */
  policyApplySwitch?: string | null;
  /** Agent:Y 線上、L 離線(其他值原樣) */
  agentOnline: string | null;
  agentLastCheck: string | null;
}

export interface SmartItAntivirusRow {
  serial: string;
  software: string | null;
  version: string | null;
  sort: number | null;
}

export interface SmartItSystemDiskRow {
  serial: string;
  drive: string;
  type: string | null;
  totalMb: number | null;
  freeMb: number | null;
}

export interface SmartItPhysicalDiskRow {
  serial: string;
  isSsd: string | null;
  ssdHealth: number | null;
  model: string | null;
  usageHours: number | null;
  capacityMb: number | null;
}

export interface SmartItUpdateLog {
  serial: string;
  type: number | null;
  result: string | null;
  title: string | null;
  installDate: string | null;
}

export interface SmartItEndpointSnapshot {
  computers: SmartItComputerRow[];
  /** 每台電腦 hotfix 清單中 Microsoft Windows 最近的安裝日(installon,YYYYMMDD) */
  lastHotfix: Map<string, string>;
  /** 近 logDays 天的 Windows Update 安裝紀錄 */
  logs: SmartItUpdateLog[];
  people: NanaPerson[];
  /** P4: software(is_antivirus = 'Y') */
  antivirus?: SmartItAntivirusRow[];
  /** P5: logical_disk(issysdisk = 'Y') */
  systemDisks?: SmartItSystemDiskRow[];
  /** P5: physical_disk(SSD 健康度) */
  physicalDisks?: SmartItPhysicalDiskRow[];
  /** P1: 每台電腦已安裝的 Windows hotfix 字串清單(供 KB 精準比對已知問題) */
  installedHotfixes?: Map<string, string[]>;
}

export interface SmartItLogicalDisk {
  drive: string;
  type: string | null;
  fileSystem: string | null;
  totalMb: number | null;
  freeMb: number | null;
  system: boolean;
}

export interface SmartItHotfix {
  product: string | null;
  hotfix: string | null;
  installOn: string | null;
}

export interface SmartItEndpointDetail {
  disks: SmartItLogicalDisk[];
  hotfixes: SmartItHotfix[];
  logs: SmartItUpdateLog[];
}

export interface SmartItEndpointSource {
  /** 全部在用的電腦 + 更新資料(約 300 台;安裝紀錄只取近 logDays 天) */
  snapshot(logDays: number, now: Date): Promise<SmartItEndpointSnapshot>;
  /** 單台明細(磁碟、已安裝更新、安裝紀錄);serial 不存在時回空陣列 */
  detail(serial: string): Promise<SmartItEndpointDetail>;
}

/** 超過視為異常,不顯示(約 400 台) */
export const MAX_COMPUTERS = 20_000;
/** 安裝紀錄上限(近一年約 3 萬筆) */
export const MAX_LOGS = 200_000;

const COMPUTERS_SQL = `SELECT TOP (${MAX_COMPUTERS + 1})
  CAST(s.serial AS NVARCHAR(100)) AS serial, s.computername, s.userid, s.last_userid, CAST(s.ip AS NVARCHAR(200)) AS ip, s.mac,
  s.nt_domain, s.os, s.os_display_version, s.os_build, s.cpu_processor, s.cpu_corecount, s.memory_physical_total, s.hdd, s.hdd_free,
  s.smbios_manufacturer, s.smbios_model, s.smbios_serialnumber, s.systemlastboottime, s.bios_date, s.audit_date, s.first_write_date, s.version,
  s.client_policy_name, s.policy_apply_switch,
  a.is_online, a.last_check_time
FROM dbo.smartit s
OUTER APPLY (SELECT TOP 1 x.is_online, x.last_check_time FROM dbo.agent_status x WHERE x.smartit_serial = s.serial ORDER BY x.last_check_time DESC) a
WHERE s.isdelete = 0`;

const LAST_HOTFIX_SQL = `SELECT CAST(smartit_serial AS NVARCHAR(100)) AS serial, MAX(installon) AS last_day
FROM dbo.hotfix WHERE product = N'Microsoft Windows' GROUP BY smartit_serial`;

/** P1: 已安裝的 Microsoft Windows hotfix 清單(含 KB 編號,與微軟已知問題比對) */
const INSTALLED_HOTFIXES_SQL = `SELECT CAST(h.smartit_serial AS NVARCHAR(100)) AS serial, h.hotfix
FROM dbo.hotfix h
JOIN dbo.smartit s ON s.serial = h.smartit_serial AND s.isdelete = 0
WHERE h.product = N'Microsoft Windows'`;

/** P4: 防毒軟體清單(antiviruses 表全空,改查 software.is_antivirus = 'Y') */
const ANTIVIRUS_SQL = `SELECT CAST(sw.smartit_serial AS NVARCHAR(100)) AS serial, sw.software, sw.version, sw.antivirus_sort
FROM dbo.software sw
JOIN dbo.smartit s ON s.serial = sw.smartit_serial AND s.isdelete = 0
WHERE sw.is_antivirus = 'Y'`;

/** P5: 系統磁碟(logical_disk.issysdisk = 'Y',供計算系統碟剩餘比例) */
const SYS_DISK_SQL = `SELECT CAST(d.smartit_serial AS NVARCHAR(100)) AS serial, d.mapping_drive, d.disk_type, d.total_space, d.free_space
FROM dbo.logical_disk d
JOIN dbo.smartit s ON s.serial = d.smartit_serial AND s.isdelete = 0
WHERE UPPER(d.issysdisk) = 'Y'`;

/** P5: 實體磁碟 SSD 健康度(physical_disk) */
const PHYSICAL_DISK_SQL = `SELECT CAST(p.smartit_serial AS NVARCHAR(100)) AS serial, p.isssd, p.ssdhealth, p.modelnumber, p.usagehours, p.capacity
FROM dbo.physical_disk p
JOIN dbo.smartit s ON s.serial = p.smartit_serial AND s.isdelete = 0`;

/** installdate 是 'YYYY/MM/DD HH:mm:ss' 字串,以字串比較取近期 */
const LOGS_SQL = `SELECT TOP (${MAX_LOGS + 1}) CAST(h.smartit_serial AS NVARCHAR(100)) AS serial, h.type, h.result, LEFT(h.title, 300) AS title, h.installdate
FROM dbo.hotfixlog h WHERE h.installdate >= @from`;

const DISK_SQL = `SELECT TOP 50 mapping_drive, disk_type, file_system, total_space, free_space, issysdisk
FROM dbo.logical_disk WHERE smartit_serial = @serial ORDER BY mapping_drive`;

const HOTFIX_SQL = `SELECT TOP 500 product, hotfix, installon FROM dbo.hotfix WHERE smartit_serial = @serial ORDER BY installon DESC`;

const DETAIL_LOGS_SQL = `SELECT TOP 500 CAST(smartit_serial AS NVARCHAR(100)) AS serial, type, result, LEFT(title, 300) AS title, installdate
FROM dbo.hotfixlog WHERE smartit_serial = @serial ORDER BY installdate DESC`;

const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** YYYY/MM/DD(installdate 的格式) */
const slashDay = (d: Date) => {
  const t = new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
  return t.replaceAll('-', '/');
};

export function createSmartItEndpointSource(cfg: SmartItDbConfig): SmartItEndpointSource {
  const query = createSmartItQuery(cfg);
  const db = cfg.smartitDb;

  const toLog = (x: Record<string, unknown>): SmartItUpdateLog => ({
    serial: String(x.serial ?? ''),
    type: num(x.type),
    result: text(x.result),
    title: text(x.title),
    installDate: text(x.installdate),
  });

  return {
    async snapshot(logDays, now) {
      const raw = await query<Record<string, unknown>>(db, (r) => r.query(COMPUTERS_SQL));
      if (raw.length > MAX_COMPUTERS) throw new SmartItDbError('query', `SmartIT 電腦超過 ${MAX_COMPUTERS} 台,不顯示`);
      const computers: SmartItComputerRow[] = raw.map((x) => ({
        serial: String(x.serial ?? ''),
        computerName: text(x.computername),
        userId: text(x.userid),
        lastUserId: text(x.last_userid),
        ip: text(x.ip),
        mac: text(x.mac),
        domain: text(x.nt_domain),
        os: text(x.os),
        osDisplayVersion: text(x.os_display_version),
        osBuild: text(x.os_build),
        cpu: text(x.cpu_processor),
        cpuCores: num(x.cpu_corecount),
        memoryMb: num(x.memory_physical_total),
        diskMb: num(x.hdd),
        diskFreeMb: num(x.hdd_free),
        manufacturer: text(x.smbios_manufacturer),
        model: text(x.smbios_model),
        serialNumber: text(x.smbios_serialnumber),
        lastBoot: text(x.systemlastboottime),
        biosDate: text(x.bios_date),
        auditDate: text(x.audit_date),
        firstSeen: text(x.first_write_date),
        agentVersion: text(x.version),
        policyName: text(x.client_policy_name),
        policyApplySwitch: text(x.policy_apply_switch),
        agentOnline: text(x.is_online),
        agentLastCheck: text(x.last_check_time),
      }));

      const from = slashDay(new Date(now.getTime() - logDays * 86_400_000));
      // 並行查詢更新紀錄、防毒、系統碟、SSD 與 NaNa 人員(降低冷快取耗時;userid=SYSTEM 改用 last_userid,兩者皆空/SYSTEM 時不查 NaNa)
      const effectiveUsers = computers.map((c) => {
        const u = c.userId?.trim();
        if (u && u.toUpperCase() !== 'SYSTEM') return u;
        const lu = c.lastUserId?.trim();
        return lu && lu.toUpperCase() !== 'SYSTEM' ? lu : null;
      });
      const [hf, installedHfRaw, lg, avRaw, sdRaw, pdRaw, people] = await Promise.all([
        query<Record<string, unknown>>(db, (r) => r.query(LAST_HOTFIX_SQL)),
        query<Record<string, unknown>>(db, (r) => r.query(INSTALLED_HOTFIXES_SQL)),
        query<Record<string, unknown>>(db, (r) => {
          r.input('from', sql.VarChar(20), from);
          return r.query(LOGS_SQL);
        }),
        query<Record<string, unknown>>(db, (r) => r.query(ANTIVIRUS_SQL)),
        query<Record<string, unknown>>(db, (r) => r.query(SYS_DISK_SQL)),
        query<Record<string, unknown>>(db, (r) => r.query(PHYSICAL_DISK_SQL)),
        fetchNanaPeople(query, cfg.nanaDb, effectiveUsers),
      ]);
      const lastHotfix = new Map<string, string>();
      for (const x of hf) if (x.serial && x.last_day) lastHotfix.set(String(x.serial), String(x.last_day));
      const installedHotfixes = new Map<string, string[]>();
      for (const x of installedHfRaw) {
        const serial = String(x.serial ?? '');
        const h = text(x.hotfix);
        if (!serial || !h) continue;
        const list = installedHotfixes.get(serial);
        if (list) list.push(h);
        else installedHotfixes.set(serial, [h]);
      }
      if (lg.length > MAX_LOGS) throw new SmartItDbError('query', `SmartIT 安裝紀錄超過 ${MAX_LOGS} 筆,不顯示`);

      const antivirus: SmartItAntivirusRow[] = avRaw.map((x) => ({
        serial: String(x.serial ?? ''),
        software: text(x.software),
        version: text(x.version),
        sort: num(x.antivirus_sort),
      }));
      const systemDisks: SmartItSystemDiskRow[] = sdRaw.map((x) => ({
        serial: String(x.serial ?? ''),
        drive: String(x.mapping_drive ?? ''),
        type: text(x.disk_type),
        totalMb: num(x.total_space),
        freeMb: num(x.free_space),
      }));
      const physicalDisks: SmartItPhysicalDiskRow[] = pdRaw.map((x) => ({
        serial: String(x.serial ?? ''),
        isSsd: text(x.isssd),
        ssdHealth: num(x.ssdhealth),
        model: text(x.modelnumber),
        usageHours: num(x.usagehours),
        capacityMb: num(x.capacity),
      }));
      return { computers, lastHotfix, installedHotfixes, logs: lg.map(toLog), people, antivirus, systemDisks, physicalDisks };
    },

    async detail(serial) {
      const bind = (r: sql.Request) => r.input('serial', sql.NVarChar(100), serial);
      const disks = await query<Record<string, unknown>>(db, (r) => bind(r).query(DISK_SQL));
      const hotfixes = await query<Record<string, unknown>>(db, (r) => bind(r).query(HOTFIX_SQL));
      const logs = await query<Record<string, unknown>>(db, (r) => bind(r).query(DETAIL_LOGS_SQL));
      return {
        disks: disks.map((x) => ({
          drive: String(x.mapping_drive ?? ''),
          type: text(x.disk_type),
          fileSystem: text(x.file_system),
          totalMb: num(x.total_space),
          freeMb: num(x.free_space),
          system: String(x.issysdisk ?? '').toUpperCase() === 'Y',
        })),
        hotfixes: hotfixes.map((x) => ({ product: text(x.product), hotfix: text(x.hotfix), installOn: text(x.installon) })),
        logs: logs.map(toLog),
      };
    },
  };
}
