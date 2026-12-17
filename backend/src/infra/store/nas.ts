/**
 * 群暉 NAS 監控設定檔(NS-7 / NS-8;docs/NAS-SYSLOG-PLAN.md §4.4、NQ4、NQ5):
 *   nas/config.json       設定與版本(敏感共用資料夾、管理員帳號、服務帳號白名單、IT 管理 IP、允許套件、預期備份工作、門檻、非上班時段、維護中開關)
 *   nas/history/*.json    寫入前保留最近 HISTORY_KEEP 份舊檔(比照 warroom.ts)
 *
 * NS-7(netops-ingest)只讀敏感共用資料夾與管理員帳號清單:
 *   - 檔案不存在或清單為空 = 沒有敏感資料夾(Read 明細一律不存、sensitive=0)、沒有管理員清單(is_admin=0);不編造預設清單。
 *   - 讀取函式不呼叫 ensureDir,可在唯讀掛載(/data:ro)安全使用。
 * NS-8(netops-api)沿用本檔的型別與讀寫函式。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, listFiles, mtimeMs, readJson, removeFile, writeAtomic, writeJson } from './files.js';

/** 歷史檔保留份數(同 warroom.ts) */
export const NAS_CONFIG_HISTORY_KEEP = 20;
const HISTORY_RE = /^config-\d{8}T\d{9}Z-v\d+\.json$/;

export interface NasOffHoursConfig {
  /** 平日下班開始小時(0–23,NQ12 預設 20) */
  startHour: number;
  /** 平日上班開始小時(0–23,NQ12 預設 7) */
  endHour: number;
  /** 國定假日 YYYY-MM-DD 清單 */
  holidays?: string[];
}

export interface NasConfigFile {
  version: number;
  updatedAt?: string;
  updatedBy?: { emp: string; name: string };
  /** 敏感共用資料夾清單(大小寫不敏感比對);空陣列 = 無敏感資料夾 */
  sensitiveShares: string[];
  /** 管理員帳號清單(正規化後比對);空陣列 = 無管理員清單 */
  adminAccounts: string[];
  /** 服務帳號白名單(備份 / 同步 / 防毒 / 索引) */
  serviceAccounts?: string[];
  /** IT 管理 IP / CIDR 白名單 */
  itAdminIps?: string[];
  /** 允許安裝的套件清單 */
  allowedPackages?: string[];
  /** 預期每日成功的 Hyper Backup 工作名稱 */
  expectedBackupJobs?: string[];
  /** 非上班時段(NQ12) */
  offHours?: NasOffHoursConfig;
  /** 偵測規則門檻覆寫(NS-8) */
  thresholds?: Record<string, number>;
  /** 勒索信檔名樣式(NF-4) */
  ransomNotePatterns?: string[];
  /** 建立危險類型檔案副檔名清單(NF-8) */
  dangerousExtensions?: string[];
  /** 建立 NTLM 雜湊外洩風險副檔名清單(NF-8,單筆即 high 且不受白名單豁免) */
  hashLeakExtensions?: string[];
  /** 僅於大量建立時提示的副檔名清單(NF-8,預設 lnk) */
  countOnlyExtensions?: string[];
  /** 危險檔案偵測豁免共用資料夾白名單(NF-8;不豁免 hashLeakExtensions 與偽裝副檔名) */
  dangerousAllowShares?: string[];
  /** 程式 / 套件檔副檔名清單(NF-9) */
  codeFileExtensions?: string[];
  /** 套件目錄標記清單(NF-9 與 NF-8 js 豁免) */
  packageDirMarkers?: string[];
  /** 是否啟用 NF-9 大量程式 / 套件檔提示(預設 true) */
  codeBurstEnabled?: boolean;
  /** 維護中截止時間 ISO 8601(NB-7;null = 未維護) */
  maintenanceUntil?: string | null;
  /** 跨資料源(AD 4625/4771)比對容許時鐘誤差秒數(預設 120) */
  clockSkewSec?: number;
  /** 是否啟用 AD 4625/4771/4776 關聯納入 NA-1 ~ NA-3(預設 false) */
  adCorrelationEnabled?: boolean;
  /** 是否啟用 NF-7 上班時段檔案日誌靜默偵測(預設 false) */
  fileLogSilentEnabled?: boolean;
}

export interface NasConfigHistoryItem {
  version: number;
  updatedAt: string | null;
  updatedBy: { emp: string; name: string } | null;
  archivedAt: string;
}

/** netops-ingest 每次解析需要的正規化查表(由 nas/config.json 萃取) */
export interface NasIngestLists {
  /** 敏感共用資料夾名稱(小寫) */
  sensitiveShares: ReadonlySet<string>;
  /** 管理員帳號(依 PARSING §4.1 正規化後轉小寫供不分大小寫比對) */
  adminAccounts: ReadonlySet<string>;
}

export const EMPTY_NAS_INGEST_LISTS: NasIngestLists = {
  sensitiveShares: new Set<string>(),
  adminAccounts: new Set<string>(),
};

export interface NasStore {
  /** 讀取 nas/config.json;檔案不存在回 null,內容損壞丟 DataFileError。不建目錄,可於唯讀掛載呼叫 */
  readConfig(): NasConfigFile | null;
  /** 檔案修改時間(毫秒);不存在回 null */
  mtime(): number | null;
  /** 整份寫入設定檔(NS-8 用):先備份舊檔到 nas/history/,保留最近 NAS_CONFIG_HISTORY_KEEP 份 */
  saveConfig(value: NasConfigFile, prevVersion: number, at?: Date): void;
  /** 歷史檔數量 */
  historyCount(): number;
  /** 讀取歷史版本摘要(最新在前,不含實體路徑) */
  readHistory(): NasConfigHistoryItem[];
}

export function createNasStore(root: string): NasStore {
  const dir = path.join(root, 'nas');
  const file = path.join(dir, 'config.json');
  const historyDir = path.join(dir, 'history');
  const histories = () =>
    listFiles(historyDir)
      .filter((n) => HISTORY_RE.test(n))
      .sort();

  return {
    readConfig: () => readJson<NasConfigFile>(file),
    mtime: () => mtimeMs(file),
    saveConfig(value, prevVersion, at = new Date()) {
      ensureDir(dir);
      let old: Buffer | null = null;
      try {
        old = fs.readFileSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (old) {
        ensureDir(historyDir);
        const stamp = at.toISOString().replace(/[-:.]/g, '');
        const v = Number.isSafeInteger(prevVersion) && prevVersion >= 0 ? prevVersion : 0;
        writeAtomic(path.join(historyDir, `config-${stamp}-v${v}.json`), old);
      }
      writeJson(file, value);
      const list = histories();
      for (const n of list.slice(0, Math.max(0, list.length - NAS_CONFIG_HISTORY_KEEP))) {
        removeFile(path.join(historyDir, n));
      }
    },
    historyCount: () => histories().length,
    readHistory(): NasConfigHistoryItem[] {
      const names = histories().reverse();
      const out: NasConfigHistoryItem[] = [];
      for (const n of names) {
        const m = /^config-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-v(\d+)\.json$/.exec(n);
        const archivedAt = m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z` : '';
        const fallbackVer = m ? Number(m[8]) : 0;
        try {
          const parsed = readJson<Partial<NasConfigFile>>(path.join(historyDir, n));
          const ver = typeof parsed?.version === 'number' && Number.isSafeInteger(parsed.version) ? parsed.version : fallbackVer;
          const by =
            parsed?.updatedBy && typeof parsed.updatedBy === 'object' && typeof parsed.updatedBy.emp === 'string'
              ? { emp: parsed.updatedBy.emp, name: typeof parsed.updatedBy.name === 'string' ? parsed.updatedBy.name : parsed.updatedBy.emp }
              : null;
          out.push({
            version: ver,
            updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
            updatedBy: by,
            archivedAt,
          });
        } catch {
          out.push({ version: fallbackVer, updatedAt: null, updatedBy: null, archivedAt });
        }
      }
      return out;
    },
  };
}

/**
 * 從 nas/config.json 物件萃取 netops-ingest 用的敏感共用資料夾與管理員帳號集合。
 * 檔案不存在、格式不符或清單為空時回傳空集合(絕不編造預設值)。
 */
export function extractNasIngestLists(raw: unknown): NasIngestLists {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_NAS_INGEST_LISTS;
  const obj = raw as Record<string, unknown>;
  const sensitiveShares = new Set<string>();
  if (Array.isArray(obj.sensitiveShares)) {
    for (const item of obj.sensitiveShares) {
      if (typeof item !== 'string') continue;
      // 容錯去除前後空白與前導 /
      const s = item.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
      if (s) sensitiveShares.add(s);
    }
  }
  const adminAccounts = new Set<string>();
  if (Array.isArray(obj.adminAccounts)) {
    for (const item of obj.adminAccounts) {
      if (typeof item !== 'string') continue;
      const a = item.trim().toLowerCase();
      if (a && a !== '-') adminAccounts.add(a);
    }
  }
  return { sensitiveShares, adminAccounts };
}

export interface NasConfigReader {
  /** 取得最新清單(依 mtime 快取,檔案變動時自動熱更新;檔案不存在回空集合) */
  getLists(): NasIngestLists;
}

/**
 * 供 netops-ingest 使用的唯讀設定監看器:每 pollMs(預設 10 秒)最多 stat 一次 mtime,
 * 檔案有變動才重新讀取 JSON;檔案損壞時記 warn 並沿用上次有效清單(初次即空集合),不中斷寫入。
 */
export function createNasConfigReader(
  store: Pick<NasStore, 'readConfig' | 'mtime'> | null,
  opts: { pollMs?: number; now?: () => number; onWarn?: (msg: string) => void } = {},
): NasConfigReader {
  if (!store) return { getLists: () => EMPTY_NAS_INGEST_LISTS };
  const pollMs = opts.pollMs ?? 10_000;
  const now = opts.now ?? Date.now;
  let lastCheck = 0;
  let lastMtime: number | null | undefined = undefined;
  let cached: NasIngestLists = EMPTY_NAS_INGEST_LISTS;

  return {
    getLists(): NasIngestLists {
      const t = now();
      if (lastMtime !== undefined && t - lastCheck < pollMs) return cached;
      lastCheck = t;
      const m = store.mtime();
      if (m === lastMtime) return cached;
      if (m === null) {
        lastMtime = null;
        cached = EMPTY_NAS_INGEST_LISTS;
        return cached;
      }
      try {
        const cfg = store.readConfig();
        cached = extractNasIngestLists(cfg);
        lastMtime = m;
      } catch (e) {
        opts.onWarn?.(`讀取 nas/config.json 失敗,沿用上次清單:${(e as Error)?.message ?? e}`);
        // 記下這次的 mtime 避免每次輪詢重複印錯;檔案再次更新時會重試
        lastMtime = m;
      }
      return cached;
    },
  };
}
