/**
 * 群暉 NAS Syslog 偵測規則引擎(NS-8;docs/NAS-SYSLOG-PLAN.md §5、docs/NAS-SYSLOG-PARSING.md §6、NQ5、NQ6、NQ12、NQ14、NQ17)。
 * 純 TypeScript 模組,不依賴 Fastify 或 I/O;規則代碼、條件與門檻可直接搬移至未來 V-c 引擎。
 *
 * 原則:
 *   - 依 PARSING §6 覆蓋度,僅對已有實收樣本的規則撰寫判斷式:NA-1~3(DSM 0x0015 + NQ17 AD 4625/4771)、NA-6、NA-8、
 *     NF-1(rename)、NF-2、NF-6(delete/rename)、NF-7、NC-2(user_modify)、NC-8(衍生)、NB-7。
 *   - 尚無樣本的 18 條規則(NA-4/5/7、NF-3~5、NC-1/3~7、NB-1~6)不猜 DSM 訊息格式,於規則登記表標示 pending-sample(待樣本)。
 *   - 清單空白降級(NQ5):NF-5 不執行;NF-1~3 無服務帳號白名單;NA-6 無管理員清單不判斷;NA-6/7 無 IT 網段不降級;
 *     NB-4 無預期工作不執行;NB-5 無允許套件只記 info。
 *   - 連續時間窗同一主體合併為一筆發現(NQ6);每筆發現保留選填 correlation(本批不填值)、dataComplete、incompleteReasons。
 */
import type {
  NasHeatRow,
  NasRuleAdFailEvent,
  NasRuleAuthEvent,
  NasRuleConfigEvent,
  NasRuleFile5mRow,
} from '../../infra/clickhouse/nas-reader.js';
import {
  ipMatchesCidrList,
  isPrivateOrInternalIpv4,
  NAS_DEFAULT_THRESHOLDS,
  type NasListKey,
  type NormalizedNasConfig,
} from './settings.js';

export type NasRuleCategory = 'auth' | 'file' | 'config' | 'backup';
export type NasFindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type NasRuleSampleStatus = 'ready' | 'partial' | 'pending-sample' | 'no-source';
export type NasRuleConfigStatus = 'configured' | 'unset' | 'not-required';
export type NasRuleEffectiveStatus = 'active' | 'degraded' | 'disabled' | 'disabled-unset' | 'pending-sample' | 'no-source';

export interface NasRuleDefinition {
  code: string;
  id: string;
  category: NasRuleCategory;
  title: string;
  window: string;
  thresholdKey?: string;
  defaultThreshold?: number;
  defaultSeverity: NasFindingSeverity;
  subjectType: 'account' | 'src_ip' | 'host' | 'share' | 'job' | 'package';
  sampleStatus: NasRuleSampleStatus;
  /** 清單為空時受影響的設定鍵(required = 空白時停用不執行;optional = 空白時降級運作) */
  requiredLists: readonly NasListKey[];
  optionalLists: readonly NasListKey[];
  missingSampleNote?: string;
  /** 填入對應清單後會產生的變化說明 */
  whenConfiguredNote?: string;
}

export interface NasRuleCatalogEntry extends NasRuleDefinition {
  currentThreshold: number | null;
  configStatus: NasRuleConfigStatus;
  effectiveStatus: NasRuleEffectiveStatus;
  statusLabel: string;
  missingLists: NasListKey[];
}

export interface NasFinding {
  /** 穩定識別鍵(供 GET /v1/nas/findings/{key}) */
  key: string;
  rule: string;
  ruleId: string;
  category: NasRuleCategory;
  title: string;
  severity: NasFindingSeverity;
  subjectType: NasRuleDefinition['subjectType'];
  subject: string;
  host: string;
  account?: string;
  srcIp?: string;
  share?: string;
  count: number;
  threshold: number | null;
  window: string;
  firstAt: string;
  lastAt: string;
  summary: string;
  evidenceSummary: Record<string, unknown>;
  /** 預留供 NS-10 關聯結果使用;NS-8 一律不填值 */
  correlation?: Record<string, unknown>;
  dataComplete: boolean;
  incompleteReasons: string[];
  /** 非故障提示（例如 AD 對應預設關閉），不影響 dataComplete */
  notes?: string[];
}

/** 常見一般副檔名(NF-1 判斷「一致的新副檔名且不在常見清單 → critical」) */
const COMMON_EXTENSIONS = new Set([
  'txt', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf', 'csv', 'rtf', 'odt', 'ods',
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'ico',
  'mp3', 'wav', 'mp4', 'mov', 'avi', 'mkv', 'zip', 'rar', '7z', 'gz', 'tar',
  'tmp', 'bak', 'old', 'log', 'json', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'md', 'html', 'htm',
  'dwg', 'dxf', 'psd', 'ai', 'indd', 'step', 'stp', 'iges', 'igs',
]);

/** 全部 30 條 NAS 偵測規則登記表(對應規劃書 §5.1–§5.4 與 PARSING §6) */
export const NAS_RULE_DEFINITIONS: readonly NasRuleDefinition[] = [
  // 類別 1:身分驗證與連線(NA-1 ~ NA-8)
  {
    code: 'NA-1',
    id: 'NAS_BRUTE_FORCE_ACCOUNT',
    category: 'auth',
    title: '單一帳號短時間大量登入失敗',
    window: '5m',
    thresholdKey: 'NA-1',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NA-1'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: 'DSM 登入失敗(0x0015)與 AD 4625/4771(NQ17)已啟用;本機帳號 SMB 失敗待 NA-4 自動封鎖樣本',
  },
  {
    code: 'NA-2',
    id: 'NAS_PASSWORD_SPRAY',
    category: 'auth',
    title: '單一來源 IP 密碼噴灑(多帳號登入失敗)',
    window: '5m',
    thresholdKey: 'NA-2',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NA-2'],
    defaultSeverity: 'critical',
    subjectType: 'src_ip',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: 'DSM 登入失敗(0x0015)與 AD 4625/4771(NQ17)已啟用;本機帳號 SMB 失敗待 NA-4 樣本',
  },
  {
    code: 'NA-3',
    id: 'NAS_FAIL_THEN_SUCCESS',
    category: 'auth',
    title: '多次登入失敗後成功登入',
    window: '10m',
    thresholdKey: 'NA-3',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NA-3'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: 'DSM 0x0015/0x0014 與 AD NQ17 + 0x0004 已啟用;本機 SMB 失敗待 NA-4 樣本',
  },
  {
    code: 'NA-4',
    id: 'NAS_AUTOBLOCK',
    category: 'auth',
    title: 'DSM 自動封鎖觸發',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'src_ip',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待需求方與 Claude 於測試 IP 觸發 DSM 自動封鎖並取得 syslog 樣本',
  },
  {
    code: 'NA-5',
    id: 'NAS_ACCOUNT_LOCKED',
    category: 'auth',
    title: '帳號保護鎖定或停用',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'medium',
    subjectType: 'account',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM 帳號保護鎖定 syslog 樣本',
  },
  {
    code: 'NA-6',
    id: 'NAS_ADMIN_LOGIN',
    category: 'auth',
    title: '管理員帳號登入 DSM / SSH',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: ['adminAccounts'],
    optionalLists: ['itAdminIps'],
    missingSampleNote: 'DSM 登入成功(0x0014)已啟用;SSH 登入待 NA-7 樣本',
    whenConfiguredNote: '填入管理員帳號清單後 NA-6 生效;填入 IT 管理 IP 後上班時段內網管理登入降為 info',
  },
  {
    code: 'NA-7',
    id: 'NAS_SSH_LOGIN',
    category: 'auth',
    title: 'SSH 登入成功',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: ['itAdminIps'],
    missingSampleNote: '待取得 DSM SSH 登入 syslog 樣本',
    whenConfiguredNote: '取得樣本後,填入 IT 管理 IP 清單可對網管維護來源降為 info',
  },
  {
    code: 'NA-8',
    id: 'NAS_LOGIN_FROM_UNUSUAL_SOURCE',
    category: 'auth',
    title: '非內網或未知來源 IP 登入 NAS',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'medium',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: ['itAdminIps'],
    missingSampleNote: '目前僅判斷非內網 / 非 IT 管理 IP；VPN 位址池與已知網段比對在 NS-10',
    whenConfiguredNote: 'NS-8 先判斷非 RFC 1918 / 非 IT 管理 IP 來源；VPN 位址池與已知網段 / IP 對照表比對在 NS-10',
  },

  // 類別 2:檔案傳輸與操作(NF-1 ~ NF-7)
  {
    code: 'NF-1',
    id: 'NAS_MASS_RENAME',
    category: 'file',
    title: '短時間大量檔案改名 / 搬移',
    window: '5m',
    thresholdKey: 'NF-1',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-1'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: ['serviceAccounts'],
    whenConfiguredNote: 'rename 與 move 皆已啟用（NQ26）；填入服務帳號清單後，列入白名單的排程 / 同步帳號將排除於告警',
  },
  {
    code: 'NF-2',
    id: 'NAS_MASS_DELETE',
    category: 'file',
    title: '短時間大量刪除檔案',
    window: '5m',
    thresholdKey: 'NF-2',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-2'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: ['serviceAccounts'],
    whenConfiguredNote: '填入服務帳號清單後,列入白名單的同步/清理帳號將排除於告警',
  },
  {
    code: 'NF-3',
    id: 'NAS_MASS_WRITE',
    category: 'file',
    title: '短時間跨多資料夾大量寫入 / 建立檔案',
    window: '5m',
    thresholdKey: 'NF-3',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-3'],
    defaultSeverity: 'medium',
    subjectType: 'account',
    sampleStatus: 'no-source',
    requiredLists: [],
    optionalLists: ['serviceAccounts'],
    missingSampleNote: '依 NQ26（2026-12-16 需求方決定），DSM SMB 傳輸日誌只收 Move / Delete / Rename，不收集 Write / Create',
    whenConfiguredNote: '需求方已決定不收集 SMB Write / Create，本規則不執行',
  },
  {
    code: 'NF-4',
    id: 'NAS_RANSOM_NOTE',
    category: 'file',
    title: '多資料夾建立疑似勒索信檔案',
    window: '15m',
    thresholdKey: 'NF-4',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-4'],
    defaultSeverity: 'critical',
    subjectType: 'account',
    sampleStatus: 'no-source',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '依 NQ26（2026-12-16 需求方決定），DSM SMB 傳輸日誌只收 Move / Delete / Rename，不收集 Create',
  },
  {
    code: 'NF-5',
    id: 'NAS_SENSITIVE_BULK_READ',
    category: 'file',
    title: '敏感共用資料夾大量讀取',
    window: '15m',
    thresholdKey: 'NF-5',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-5'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'no-source',
    requiredLists: ['sensitiveShares'],
    optionalLists: ['serviceAccounts'],
    missingSampleNote: '依 NQ26（2026-12-16 需求方決定），DSM SMB 傳輸日誌只收 Move / Delete / Rename，不收集 Read',
    whenConfiguredNote: '需求方已決定不收集 SMB Read，本規則不執行',
  },
  {
    code: 'NF-6',
    id: 'NAS_OFF_HOURS_BULK',
    category: 'file',
    title: '非上班時段大量檔案操作',
    window: '1h',
    thresholdKey: 'NF-6',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-6'],
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: ['sensitiveShares', 'serviceAccounts'],
    whenConfiguredNote: '涵蓋已收集之 delete / rename / move（NQ26 不收集 read）；填入敏感共用資料夾後命中敏感區（含 S2 移入敏感資料夾）升級為 critical；填入服務帳號後排除排程備份帳號',
  },
  {
    code: 'NF-7',
    id: 'NAS_FILE_LOG_SILENT',
    category: 'file',
    title: '上班時段檔案日誌中斷靜默',
    window: '30m',
    thresholdKey: 'NF-7',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NF-7'],
    defaultSeverity: 'medium',
    subjectType: 'host',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '檔案日誌只收 Move / Delete / Rename（NQ26），30 分鐘沒有檔案日誌是常態；防禦規避由 NB-7、NC-7 偵測',
  },

  // 類別 3:權限與組態異動(NC-1 ~ NC-8)
  {
    code: 'NC-1',
    id: 'NAS_ADMIN_GROUP_CHANGE',
    category: 'config',
    title: 'administrators 群組成員異動',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'critical',
    subjectType: 'account',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: ['adminAccounts'],
    missingSampleNote: '待取得 DSM administrators 群組異動 syslog 樣本',
  },
  {
    code: 'NC-2',
    id: 'NAS_USER_CHANGE',
    category: 'config',
    title: '本機使用者帳號異動',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'medium',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '修改使用者描述(user_modify)已啟用;新增本機帳號、改密碼、啟用/停用待補樣本',
  },
  {
    code: 'NC-3',
    id: 'NAS_SHARE_PERMISSION_CHANGE',
    category: 'config',
    title: '共用資料夾權限或建刪異動',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'medium',
    subjectType: 'share',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: ['sensitiveShares'],
    missingSampleNote: '檔案 ACL 變更（Permission change）依 NQ26 不收集；共用資料夾權限設定與建刪異動仍待 DSM 系統事件 syslog 樣本',
    whenConfiguredNote: '取得共用資料夾權限設定樣本後，填入敏感共用資料夾清單可對敏感區異動升級為 high',
  },
  {
    code: 'NC-4',
    id: 'NAS_INSECURE_SERVICE_ENABLED',
    category: 'config',
    title: '開啟不安全服務(SSH / Telnet / SMBv1 / FTP)',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM 服務開關 syslog 樣本',
  },
  {
    code: 'NC-5',
    id: 'NAS_FIREWALL_CHANGE',
    category: 'config',
    title: '防火牆或自動封鎖設定異動',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM 防火牆 / 自動封鎖設定異動 syslog 樣本',
  },
  {
    code: 'NC-6',
    id: 'NAS_TASK_SCHEDULER_CHANGE',
    category: 'config',
    title: '工作排程器新增或修改',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM 工作排程器異動 syslog 樣本',
  },
  {
    code: 'NC-7',
    id: 'NAS_LOG_SETTING_CHANGE',
    category: 'config',
    title: 'Log Center 傳送設定變更或清除日誌',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'critical',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM Log Center 設定變更 / 清除日誌 syslog 樣本',
  },
  {
    code: 'NC-8',
    id: 'NAS_OFF_HOURS_CONFIG_CHANGE',
    category: 'config',
    title: '非上班時段發生組態或權限異動',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '衍生自 NC-1 ~ NC-7,目前隨 NC-2(修改使用者描述)運作',
  },

  // 類別 4:備份與系統狀態(NB-1 ~ NB-7)
  {
    code: 'NB-1',
    id: 'NAS_SNAPSHOT_DELETED',
    category: 'backup',
    title: '快照被刪除',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'critical',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得類別 4 快照刪除 syslog 樣本並確認能否區分手動/排程刪除',
  },
  {
    code: 'NB-2',
    id: 'NAS_SNAPSHOT_DISABLED',
    category: 'backup',
    title: '快照排程停用或保留縮短',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'critical',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得類別 4 快照排程變更 syslog 樣本',
  },
  {
    code: 'NB-3',
    id: 'NAS_HYPERBACKUP_FAILED',
    category: 'backup',
    title: 'Hyper Backup 備份失敗',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'job',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 Hyper Backup 失敗 syslog 樣本',
  },
  {
    code: 'NB-4',
    id: 'NAS_BACKUP_MISSING',
    category: 'backup',
    title: '預期 Hyper Backup 備份逾期未成功',
    window: '26h',
    thresholdKey: 'NB-4',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NB-4'],
    defaultSeverity: 'high',
    subjectType: 'job',
    sampleStatus: 'pending-sample',
    requiredLists: ['expectedBackupJobs'],
    optionalLists: [],
    missingSampleNote: '待取得 Hyper Backup 成功 syslog 樣本',
    whenConfiguredNote: '需同時取得 Hyper Backup 成功樣本並填入預期備份工作名稱後才執行',
  },
  {
    code: 'NB-5',
    id: 'NAS_PACKAGE_INSTALLED',
    category: 'backup',
    title: '套件安裝或移除',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'package',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: ['allowedPackages'],
    missingSampleNote: '待取得 DSM 套件安裝 / 移除 / 更新 syslog 樣本',
    whenConfiguredNote: '未設定允許套件清單時僅記 info;取得樣本並填入清單後,清單外安裝將升級為 high',
  },
  {
    code: 'NB-6',
    id: 'NAS_UNEXPECTED_REBOOT',
    category: 'backup',
    title: 'NAS 異常重開機',
    window: 'realtime',
    defaultThreshold: 1,
    defaultSeverity: 'high',
    subjectType: 'host',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得 DSM 異常關機 / 開機 syslog 樣本',
  },
  {
    code: 'NB-7',
    id: 'NAS_SYSLOG_SILENT',
    category: 'backup',
    title: 'NAS Syslog 靜默中斷',
    window: '15m',
    thresholdKey: 'NB-7',
    defaultThreshold: NAS_DEFAULT_THRESHOLDS['NB-7'],
    defaultSeverity: 'high',
    subjectType: 'host',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: [],
  },
];

const SEVERITY_ORDER: Record<NasFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export function escalateSeverity(s: NasFindingSeverity): NasFindingSeverity {
  if (s === 'info' || s === 'low') return 'medium';
  if (s === 'medium') return 'high';
  return 'critical';
}

const TAIPEI_OFFSET_MS = 8 * 3600_000;

/** 判斷指定 UTC 毫秒在台灣時間是否屬於非上班時段(NQ12:平日 startHour–endHour、週末六日、或國定假日) */
export function isOffHours(ms: number, offHours: NormalizedNasConfig['offHours']): boolean {
  const local = new Date(ms + TAIPEI_OFFSET_MS);
  const dow = local.getUTCDay(); // 0=Sun, 6=Sat
  if (dow === 0 || dow === 6) return true;
  const y = local.getUTCFullYear();
  const mo = String(local.getUTCMonth() + 1).padStart(2, '0');
  const d = String(local.getUTCDate()).padStart(2, '0');
  const dayStr = `${y}-${mo}-${d}`;
  if (offHours.holidays.includes(dayStr)) return true;
  const h = local.getUTCHours();
  const start = offHours.startHour;
  const end = offHours.endHour;
  if (start === end) return false;
  if (start > end) return h >= start || h < end;
  return h >= start && h < end;
}

/** 判斷目前是否在維護時段內(NB-7 / NF-7) */
export function isMaintenanceActive(maintenanceUntil: string | null, nowMs: number): boolean {
  if (!maintenanceUntil) return false;
  const untilMs = Date.parse(maintenanceUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/** 依目前設定組出 30 條規則的即時狀態目錄(含 待樣本 / 未設定 / 降級 標示) */
export function buildRuleCatalog(cfg: NormalizedNasConfig): NasRuleCatalogEntry[] {
  const listCount = (k: NasListKey): number => cfg[k].length;
  return NAS_RULE_DEFINITIONS.map((def) => {
    const missingRequired = def.requiredLists.filter((k) => listCount(k) === 0);
    const missingOptional = def.optionalLists.filter((k) => listCount(k) === 0);
    const missingLists = [...missingRequired, ...missingOptional];
    const currentThreshold = def.thresholdKey ? (cfg.thresholds[def.thresholdKey] ?? def.defaultThreshold ?? null) : (def.defaultThreshold ?? null);

    let configStatus: NasRuleConfigStatus = 'not-required';
    if (def.requiredLists.length > 0 || def.optionalLists.length > 0) {
      configStatus = missingLists.length > 0 ? 'unset' : 'configured';
    }

    let effectiveStatus: NasRuleEffectiveStatus;
    let statusLabel: string;
    let missingSampleNote = def.missingSampleNote;

    if (def.sampleStatus === 'no-source') {
      effectiveStatus = 'no-source';
      statusLabel = '不收集（需求方決定不開）';
    } else if (def.sampleStatus === 'pending-sample') {
      effectiveStatus = 'pending-sample';
      statusLabel = missingRequired.length > 0 ? '待樣本（且清單未設定）' : '待樣本';
    } else if (def.code === 'NF-7' && !cfg.fileLogSilentEnabled) {
      effectiveStatus = 'disabled';
      statusLabel = '停用';
      missingSampleNote = '檔案日誌只收 Move / Delete / Rename（NQ26），30 分鐘沒有檔案日誌是常態；防禦規避由 NB-7、NC-7 偵測';
    } else if (def.code === 'NF-7' && cfg.fileLogSilentEnabled) {
      effectiveStatus = 'active';
      statusLabel = '啟用';
      missingSampleNote = undefined;
    } else if ((def.code === 'NA-1' || def.code === 'NA-2' || def.code === 'NA-3') && !cfg.adCorrelationEnabled) {
      effectiveStatus = 'active';
      statusLabel = '部分啟用（AD 對應待實測）';
      missingSampleNote =
        def.code === 'NA-3'
          ? 'DSM 0x0015/0x0014 已啟用；AD 4625/4771 關聯預設關閉（DC 端欄位待實測，可由 adCorrelationEnabled 開啟）；本機 SMB 失敗待 NA-4 樣本'
          : 'DSM 登入失敗(0x0015)已啟用；AD 4625/4771 關聯預設關閉（DC 端欄位待實測，可由 adCorrelationEnabled 開啟）；本機帳號 SMB 失敗待 NA-4 樣本';
    } else if (missingRequired.length > 0) {
      effectiveStatus = 'disabled-unset';
      statusLabel = '未設定（不執行）';
    } else if (missingOptional.length > 0) {
      effectiveStatus = 'degraded';
      statusLabel = def.sampleStatus === 'partial' ? '部分啟用（清單未設定，降級）' : '啟用（清單未設定，降級）';
    } else {
      effectiveStatus = 'active';
      statusLabel = def.sampleStatus === 'partial' ? '部分啟用' : '啟用';
    }

    return {
      ...def,
      missingSampleNote,
      currentThreshold,
      configStatus,
      effectiveStatus,
      statusLabel,
      missingLists,
    };
  });
}

export interface NasRuleEvalInput {
  fromMs: number;
  toMs: number;
  nowMs: number;
  config: NormalizedNasConfig;
  authEvents: readonly NasRuleAuthEvent[];
  configEvents: readonly NasRuleConfigEvent[];
  file5m: readonly NasRuleFile5mRow[];
  /** 期間內 nas_file_ops 中 sensitive = 1 的帳號與小時(含 S2 移入敏感資料夾) */
  sensitiveFileHours?: readonly { hour: number; account: string; shares: string[] }[];
  heat5m: readonly NasHeatRow[];
  /** NQ17:AD 4625 / 4771 登入失敗(null 表示 AD 查詢失敗或未啟用,須標示不完整) */
  adFailEvents: readonly NasRuleAdFailEvent[] | null;
  adIncompleteReason?: string;
  /** 主機最後收到時間(來自 Redis netops:nas:status:{host},供 NB-7) */
  hostLastReceived: readonly { host: string; lastReceivedAtMs: number | null }[];
}

export interface NasRuleEvalOutput {
  findings: NasFinding[];
  dataComplete: boolean;
  incompleteReasons: string[];
  notes: string[];
}

const FIVE_MIN_MS = 5 * 60_000;
const TEN_MIN_MS = 10 * 60_000;
const HOUR_MS = 3600_000;

function normAccKey(a: string): string {
  return a.trim().toLowerCase();
}

function normSamKey(a: string): string {
  const s = a.trim().toLowerCase();
  const bs = s.lastIndexOf('\\');
  const tail = bs >= 0 ? s.slice(bs + 1) : s;
  const at = tail.indexOf('@');
  return at >= 0 ? tail.slice(0, at) : tail;
}

function makeFindingKey(rule: string, subject: string, firstAtMs: number): string {
  const safeSub = subject.replace(/[^A-Za-z0-9._:@\\/-]/g, '_').slice(0, 80) || 'unknown';
  return `${rule}:${safeSub}:${Math.floor(firstAtMs / 60_000)}`;
}

interface UnifiedFailEvent {
  eventTime: number;
  host: string;
  account: string;
  accountKey: string;
  srcIp: string;
  source: 'dsm' | 'ad-nq17';
}

/** 合併同一主體連續時間窗的區間 */
function mergeConsecutiveBuckets<T extends { bucket: number }>(
  items: readonly T[],
  stepMs: number,
): T[][] {
  if (!items.length) return [];
  const sorted = [...items].sort((a, b) => a.bucket - b.bucket);
  const groups: T[][] = [];
  for (const it of sorted) {
    const cur = groups[groups.length - 1];
    if (!cur) {
      groups.push([it]);
    } else {
      const lastBucket = cur[cur.length - 1]!.bucket;
      if (it.bucket <= lastBucket + stepMs) cur.push(it);
      else groups.push([it]);
    }
  }
  return groups;
}

/**
 * 執行全部已就緒的 NAS 偵測規則(純函式)。
 */
export function evaluateNasRules(input: NasRuleEvalInput): NasRuleEvalOutput {
  const { config, fromMs, toMs, nowMs } = input;
  const findings: NasFinding[] = [];
  const globalIncompleteReasons: string[] = [];

  const adEnabled = config.adCorrelationEnabled;
  const adFailed = adEnabled && input.adFailEvents === null;
  const adIncompleteMsg = input.adIncompleteReason ?? 'SMB 失敗資料不完整(AD 4625/4771 查詢失敗)';
  if (adFailed) {
    globalIncompleteReasons.push(adIncompleteMsg);
  }

  const sensitiveSet = new Set(config.sensitiveShares.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const adminSet = new Set(config.adminAccounts.map((a) => normAccKey(a)).filter(Boolean));
  const serviceSet = new Set(config.serviceAccounts.map((a) => normAccKey(a)).filter(Boolean));
  const itAdminIps = config.itAdminIps;
  const inMaintenance = isMaintenanceActive(config.maintenanceUntil, nowMs);

  const th = (code: string) => config.thresholds[code] ?? NAS_DEFAULT_THRESHOLDS[code] ?? 1;

  // B1 / NQ17: 收集時間窗內有 NAS 0x0004 或 WinFileService 活動的來源 IP 與對應容許時間區間
  //   - 0x0004 事件: [t - skew, t + skew]
  //   - file5m(5 分鐘桶): [bucket - skew, bucket + 5 分鐘 + skew]
  const skewMs = config.clockSkewSec * 1000;
  const nasActiveIpWindows = new Map<string, { start: number; end: number }[]>();
  const recordNasWindow = (ip: string, start: number, end: number) => {
    if (!ip) return;
    let arr = nasActiveIpWindows.get(ip);
    if (!arr) {
      arr = [];
      nasActiveIpWindows.set(ip, arr);
    }
    arr.push({ start, end });
  };
  for (const ev of input.authEvents) {
    if (ev.action === 'share_access' || ev.eventId === '0x0004') {
      recordNasWindow(ev.srcIp, ev.eventTime - skewMs, ev.eventTime + skewMs);
    }
  }
  for (const f of input.file5m) {
    recordNasWindow(f.srcIp, f.bucket - skewMs, f.bucket + FIVE_MIN_MS + skewMs);
  }

  // 合併失敗事件:DSM 0x0015 + (若 adCorrelationEnabled=true) NQ17 AD 4625/4771
  const failEvents: UnifiedFailEvent[] = [];
  for (const ev of input.authEvents) {
    if (ev.action !== 'login_fail') continue;
    if (!ev.account && !ev.srcIp) continue;
    failEvents.push({
      eventTime: ev.eventTime,
      host: ev.host,
      account: ev.account || '(unknown)',
      accountKey: normAccKey(ev.account || '(unknown)'),
      srcIp: ev.srcIp,
      source: 'dsm',
    });
  }
  if (adEnabled && input.adFailEvents) {
    for (const adEv of input.adFailEvents) {
      if (!adEv.srcIp) continue;
      const wins = nasActiveIpWindows.get(adEv.srcIp);
      if (!wins || !wins.length) continue;
      const matched = wins.some((w) => adEv.eventTime >= w.start && adEv.eventTime <= w.end);
      if (!matched) continue;
      const acc = adEv.account || '(unknown)';
      failEvents.push({
        eventTime: adEv.eventTime,
        host: 'AD(NQ17)',
        account: acc,
        accountKey: normSamKey(acc),
        srcIp: adEv.srcIp,
        source: 'ad-nq17',
      });
    }
  }

  // adCorrelationEnabled=false 是設定而非故障，不把 dataComplete 設成 false，說明文字放在 notes 而非 incompleteReasons(NS-10 §3.1)
  const authAvailable = !adFailed;
  const authIncomplete = adFailed ? [adIncompleteMsg] : [];
  const authNotes = !adEnabled
    ? ['AD 4625/4771 對應預設關閉（DC 端欄位待實測，僅計入 DSM 驗證事件）']
    : [];

  // ===== NA-1: 單一帳號 5 分鐘登入失敗 ≥ 門檻 =====
  {
    const limit = th('NA-1');
    const byAccBucket = new Map<string, { bucket: number; account: string; count: number; ips: Set<string>; hosts: Set<string>; sources: Set<string>; minT: number; maxT: number }>();
    for (const ev of failEvents) {
      if (!ev.account || ev.account === '(unknown)') continue;
      const bucket = Math.floor(ev.eventTime / FIVE_MIN_MS) * FIVE_MIN_MS;
      const k = `${ev.accountKey}\0${bucket}`;
      let cur = byAccBucket.get(k);
      if (!cur) {
        cur = { bucket, account: ev.account, count: 0, ips: new Set(), hosts: new Set(), sources: new Set(), minT: ev.eventTime, maxT: ev.eventTime };
        byAccBucket.set(k, cur);
      }
      cur.count++;
      if (ev.srcIp) cur.ips.add(ev.srcIp);
      if (ev.host) cur.hosts.add(ev.host);
      cur.sources.add(ev.source);
      if (ev.eventTime < cur.minT) cur.minT = ev.eventTime;
      if (ev.eventTime > cur.maxT) cur.maxT = ev.eventTime;
    }
    const triggeredByAcc = new Map<string, typeof byAccBucket extends Map<string, infer V> ? V[] : never>();
    for (const entry of byAccBucket.values()) {
      if (entry.count < limit) continue;
      const accKey = normAccKey(entry.account);
      const arr = triggeredByAcc.get(accKey) ?? [];
      arr.push(entry);
      triggeredByAcc.set(accKey, arr);
    }
    for (const entries of triggeredByAcc.values()) {
      for (const grp of mergeConsecutiveBuckets(entries, FIVE_MIN_MS)) {
        const total = grp.reduce((s, x) => s + x.count, 0);
        const ips = [...new Set(grp.flatMap((x) => [...x.ips]))];
        const hosts = [...new Set(grp.flatMap((x) => [...x.hosts]))];
        const sources = [...new Set(grp.flatMap((x) => [...x.sources]))];
        const firstMs = Math.min(...grp.map((x) => x.minT));
        const lastMs = Math.max(...grp.map((x) => x.maxT));
        const acc = grp[0]!.account;
        findings.push({
          key: makeFindingKey('NA-1', acc, firstMs),
          rule: 'NA-1',
          ruleId: 'NAS_BRUTE_FORCE_ACCOUNT',
          category: 'auth',
          title: '單一帳號短時間大量登入失敗',
          severity: 'high',
          subjectType: 'account',
          subject: acc,
          host: hosts[0] ?? '',
          account: acc,
          srcIp: ips[0] ?? '',
          count: total,
          threshold: limit,
          window: '5m',
          firstAt: new Date(firstMs).toISOString(),
          lastAt: new Date(lastMs).toISOString(),
          summary: `帳號 ${acc} 於 5 分鐘窗內登入失敗 ${total} 次（門檻 ≥ ${limit}，來源 IP ${ips.length} 個）`,
          evidenceSummary: { failCount: total, distinctIps: ips.length, ips: ips.slice(0, 10), sources, windowsMerged: grp.length },
          dataComplete: authAvailable,
          incompleteReasons: [...authIncomplete],
          ...(authNotes.length ? { notes: [...authNotes] } : {}),
        });
      }
    }
  }

  // ===== NA-2: 單一來源 IP 5 分鐘內失敗不同帳號數 ≥ 門檻 =====
  {
    const limit = th('NA-2');
    const byIpBucket = new Map<string, { bucket: number; srcIp: string; accounts: Set<string>; count: number; hosts: Set<string>; sources: Set<string>; minT: number; maxT: number }>();
    for (const ev of failEvents) {
      if (!ev.srcIp) continue;
      // 若已設定 IT 管理 IP 清單且命中則跳過? 規劃書 NA-2 只提共用電腦白名單 IP,不排除未知攻擊
      const bucket = Math.floor(ev.eventTime / FIVE_MIN_MS) * FIVE_MIN_MS;
      const k = `${ev.srcIp}\0${bucket}`;
      let cur = byIpBucket.get(k);
      if (!cur) {
        cur = { bucket, srcIp: ev.srcIp, accounts: new Set(), count: 0, hosts: new Set(), sources: new Set(), minT: ev.eventTime, maxT: ev.eventTime };
        byIpBucket.set(k, cur);
      }
      cur.count++;
      if (ev.account && ev.account !== '(unknown)') cur.accounts.add(ev.accountKey);
      if (ev.host) cur.hosts.add(ev.host);
      cur.sources.add(ev.source);
      if (ev.eventTime < cur.minT) cur.minT = ev.eventTime;
      if (ev.eventTime > cur.maxT) cur.maxT = ev.eventTime;
    }
    const triggeredByIp = new Map<string, typeof byIpBucket extends Map<string, infer V> ? V[] : never>();
    for (const entry of byIpBucket.values()) {
      if (entry.accounts.size < limit) continue;
      const arr = triggeredByIp.get(entry.srcIp) ?? [];
      arr.push(entry);
      triggeredByIp.set(entry.srcIp, arr);
    }
    for (const entries of triggeredByIp.values()) {
      for (const grp of mergeConsecutiveBuckets(entries, FIVE_MIN_MS)) {
        const allAcc = new Set(grp.flatMap((x) => [...x.accounts]));
        const totalFails = grp.reduce((s, x) => s + x.count, 0);
        const hosts = [...new Set(grp.flatMap((x) => [...x.hosts]))];
        const sources = [...new Set(grp.flatMap((x) => [...x.sources]))];
        const firstMs = Math.min(...grp.map((x) => x.minT));
        const lastMs = Math.max(...grp.map((x) => x.maxT));
        const ip = grp[0]!.srcIp;
        findings.push({
          key: makeFindingKey('NA-2', ip, firstMs),
          rule: 'NA-2',
          ruleId: 'NAS_PASSWORD_SPRAY',
          category: 'auth',
          title: '單一來源 IP 密碼噴灑(多帳號登入失敗)',
          severity: 'critical',
          subjectType: 'src_ip',
          subject: ip,
          host: hosts[0] ?? '',
          srcIp: ip,
          count: allAcc.size,
          threshold: limit,
          window: '5m',
          firstAt: new Date(firstMs).toISOString(),
          lastAt: new Date(lastMs).toISOString(),
          summary: `來源 IP ${ip} 於 5 分鐘窗內嘗試 ${allAcc.size} 個不同帳號失敗（總失敗 ${totalFails} 次，門檻 ≥ ${limit} 個帳號）`,
          evidenceSummary: { distinctAccounts: allAcc.size, totalFails, accountsSample: [...allAcc].slice(0, 10), sources, windowsMerged: grp.length },
          dataComplete: authAvailable,
          incompleteReasons: [...authIncomplete],
          ...(authNotes.length ? { notes: [...authNotes] } : {}),
        });
      }
    }
  }

  // ===== NA-3: 10 分鐘內失敗 ≥ N 次後同帳號成功登入 =====
  {
    const limit = th('NA-3');
    const successes = input.authEvents
      .filter((e) => (e.action === 'login_ok' || e.action === 'share_access') && e.account)
      .sort((a, b) => a.eventTime - b.eventTime);
    const triggeredAcc = new Map<string, { account: string; host: string; srcIp: string; failCount: number; firstFailMs: number; successMs: number; sources: Set<string> }>();
    for (const ok of successes) {
      const okKey = normAccKey(ok.account);
      const okSam = normSamKey(ok.account);
      const winStart = ok.eventTime - TEN_MIN_MS;
      const priorFails = failEvents.filter(
        (f) =>
          f.eventTime >= winStart &&
          f.eventTime <= ok.eventTime + skewMs &&
          (f.accountKey === okKey || normSamKey(f.account) === okSam || (ok.srcIp && f.srcIp === ok.srcIp)),
      );
      if (priorFails.length < limit) continue;
      const firstFailMs = Math.min(...priorFails.map((f) => f.eventTime));
      const existing = triggeredAcc.get(okKey);
      if (!existing || ok.eventTime - existing.successMs > TEN_MIN_MS) {
        triggeredAcc.set(okKey, {
          account: ok.account,
          host: ok.host,
          srcIp: ok.srcIp,
          failCount: priorFails.length,
          firstFailMs,
          successMs: ok.eventTime,
          sources: new Set(priorFails.map((f) => f.source)),
        });
      } else {
        existing.failCount = Math.max(existing.failCount, priorFails.length);
        existing.successMs = ok.eventTime;
        for (const f of priorFails) existing.sources.add(f.source);
      }
    }
    for (const item of triggeredAcc.values()) {
      findings.push({
        key: makeFindingKey('NA-3', item.account, item.firstFailMs),
        rule: 'NA-3',
        ruleId: 'NAS_FAIL_THEN_SUCCESS',
        category: 'auth',
        title: '多次登入失敗後成功登入',
        severity: 'high',
        subjectType: 'account',
        subject: item.account,
        host: item.host,
        account: item.account,
        srcIp: item.srcIp,
        count: item.failCount,
        threshold: limit,
        window: '10m',
        firstAt: new Date(item.firstFailMs).toISOString(),
        lastAt: new Date(item.successMs).toISOString(),
        summary: `帳號 ${item.account} 在 10 分鐘內先失敗 ${item.failCount} 次（門檻 ≥ ${limit}）後成功登入`,
        evidenceSummary: { failCount: item.failCount, sources: [...item.sources] },
        dataComplete: authAvailable,
        incompleteReasons: [...authIncomplete],
        ...(authNotes.length ? { notes: [...authNotes] } : {}),
      });
    }
  }

  // ===== NA-6: 管理員帳號登入(NQ5:沒有管理員清單不判斷;沒有 IT 網段不降級嚴重度) =====
  if (adminSet.size > 0) {
    const adminLogins = input.authEvents.filter(
      (e) =>
        e.action === 'login_ok' &&
        (e.protocol === 'dsm' || e.protocol === 'ssh' || e.eventId === '0x0014') &&
        e.account &&
        (adminSet.has(normAccKey(e.account)) || e.isAdmin),
    );
    const byAcc = new Map<string, NasRuleAuthEvent[]>();
    for (const ev of adminLogins) {
      const k = normAccKey(ev.account);
      const arr = byAcc.get(k) ?? [];
      arr.push(ev);
      byAcc.set(k, arr);
    }
    for (const list of byAcc.values()) {
      const sorted = [...list].sort((a, b) => a.eventTime - b.eventTime);
      let worst: NasFindingSeverity = 'info';
      const ips = new Set<string>();
      let offCount = 0;
      let nonItCount = 0;
      for (const ev of sorted) {
        if (ev.srcIp) ips.add(ev.srcIp);
        const off = isOffHours(ev.eventTime, config.offHours);
        const inIt = itAdminIps.length > 0 && ev.srcIp ? ipMatchesCidrList(ev.srcIp, itAdminIps) : false;
        if (off) offCount++;
        if (!inIt) nonItCount++;
        // NQ5: 沒有 IT 網段清單時不降級嚴重度(維持 high);有 IT 網段且上班時段內從 IT 網段登入才降為 info
        const sev: NasFindingSeverity = !off && inIt ? 'info' : 'high';
        if (SEVERITY_ORDER[sev] > SEVERITY_ORDER[worst]) worst = sev;
      }
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      findings.push({
        key: makeFindingKey('NA-6', first.account, first.eventTime),
        rule: 'NA-6',
        ruleId: 'NAS_ADMIN_LOGIN',
        category: 'auth',
        title: '管理員帳號登入 DSM / SSH',
        severity: worst,
        subjectType: 'account',
        subject: first.account,
        host: first.host,
        account: first.account,
        srcIp: first.srcIp,
        count: sorted.length,
        threshold: 1,
        window: 'realtime',
        firstAt: new Date(first.eventTime).toISOString(),
        lastAt: new Date(last.eventTime).toISOString(),
        summary:
          itAdminIps.length === 0
            ? `管理員 ${first.account} 登入 ${sorted.length} 次（IT 管理網段未設定，不降級嚴重度）`
            : worst === 'info'
              ? `管理員 ${first.account} 於上班時段自 IT 管理網段登入 ${sorted.length} 次`
              : `管理員 ${first.account} 登入 ${sorted.length} 次（非上班時段 ${offCount} 次、非 IT 網段 ${nonItCount} 次）`,
        evidenceSummary: { loginCount: sorted.length, ips: [...ips].slice(0, 10), offHoursCount: offCount, nonItIpCount: nonItCount, itAdminIpsConfigured: itAdminIps.length > 0 },
        dataComplete: true,
        incompleteReasons: [],
      });
    }
  }

  // ===== NA-8: 非內網或未知來源 IP 登入 NAS =====
  {
    const unusual = input.authEvents.filter((e) => {
      if (e.action !== 'login_ok' && e.action !== 'share_access') return false;
      if (!e.srcIp || e.srcIp === '::') return false;
      if (itAdminIps.length > 0 && ipMatchesCidrList(e.srcIp, itAdminIps)) return false;
      return !isPrivateOrInternalIpv4(e.srcIp);
    });
    const byAccIp = new Map<string, NasRuleAuthEvent[]>();
    for (const ev of unusual) {
      const k = `${normAccKey(ev.account || '(unknown)')}\0${ev.srcIp}`;
      const arr = byAccIp.get(k) ?? [];
      arr.push(ev);
      byAccIp.set(k, arr);
    }
    for (const list of byAccIp.values()) {
      const sorted = [...list].sort((a, b) => a.eventTime - b.eventTime);
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      const acc = first.account || '(unknown)';
      findings.push({
        key: makeFindingKey('NA-8', `${acc}@${first.srcIp}`, first.eventTime),
        rule: 'NA-8',
        ruleId: 'NAS_LOGIN_FROM_UNUSUAL_SOURCE',
        category: 'auth',
        title: '非內網或未知來源 IP 登入 NAS',
        severity: 'medium',
        subjectType: 'account',
        subject: acc,
        host: first.host,
        account: acc,
        srcIp: first.srcIp,
        count: sorted.length,
        threshold: 1,
        window: 'realtime',
        firstAt: new Date(first.eventTime).toISOString(),
        lastAt: new Date(last.eventTime).toISOString(),
        summary: `帳號 ${acc} 自非內網位址 ${first.srcIp} 成功連線 ${sorted.length} 次`,
        evidenceSummary: { count: sorted.length, protocols: [...new Set(sorted.map((x) => x.protocol).filter(Boolean))] },
        dataComplete: true,
        incompleteReasons: [],
      });
    }
  }

  // ===== NF-1: 5 分鐘大量 rename / move =====
  {
    const limit = th('NF-1');
    const byAccBucket = new Map<string, { bucket: number; account: string; host: string; ips: Set<string>; shares: Set<string>; opCount: number; extChanged: number; topExtTo: Set<string> }>();
    for (const r of input.file5m) {
      if (r.action !== 'rename' && r.action !== 'move') continue;
      if (!r.account) continue;
      const ak = normAccKey(r.account);
      if (serviceSet.has(ak)) continue;
      const k = `${ak}\0${r.bucket}`;
      let cur = byAccBucket.get(k);
      if (!cur) {
        cur = { bucket: r.bucket, account: r.account, host: r.host, ips: new Set(), shares: new Set(), opCount: 0, extChanged: 0, topExtTo: new Set() };
        byAccBucket.set(k, cur);
      }
      cur.opCount += r.opCount;
      cur.extChanged += r.extChanged;
      if (r.srcIp) cur.ips.add(r.srcIp);
      if (r.share) cur.shares.add(r.share);
      for (const e of r.topExtTo) if (e) cur.topExtTo.add(e.toLowerCase());
    }
    const triggered = new Map<string, typeof byAccBucket extends Map<string, infer V> ? V[] : never>();
    for (const e of byAccBucket.values()) {
      if (e.opCount < limit) continue;
      const ak = normAccKey(e.account);
      const arr = triggered.get(ak) ?? [];
      arr.push(e);
      triggered.set(ak, arr);
    }
    for (const entries of triggered.values()) {
      for (const grp of mergeConsecutiveBuckets(entries, FIVE_MIN_MS)) {
        const total = grp.reduce((s, x) => s + x.opCount, 0);
        const totalExtChanged = grp.reduce((s, x) => s + x.extChanged, 0);
        const extRatio = total > 0 ? totalExtChanged / total : 0;
        const extToAll = [...new Set(grp.flatMap((x) => [...x.topExtTo]))];
        const suspiciousSingleExt = extToAll.length === 1 && !COMMON_EXTENSIONS.has(extToAll[0]!) && totalExtChanged > 0;
        const severity: NasFindingSeverity = extRatio >= 0.5 || suspiciousSingleExt ? 'critical' : 'high';
        const ips = [...new Set(grp.flatMap((x) => [...x.ips]))];
        const shares = [...new Set(grp.flatMap((x) => [...x.shares]))];
        const firstMs = grp[0]!.bucket;
        const lastMs = grp[grp.length - 1]!.bucket + FIVE_MIN_MS;
        const acc = grp[0]!.account;
        findings.push({
          key: makeFindingKey('NF-1', acc, firstMs),
          rule: 'NF-1',
          ruleId: 'NAS_MASS_RENAME',
          category: 'file',
          title: '短時間大量檔案改名 / 搬移',
          severity,
          subjectType: 'account',
          subject: acc,
          host: grp[0]!.host,
          account: acc,
          srcIp: ips[0] ?? '',
          share: shares[0] ?? '',
          count: total,
          threshold: limit,
          window: '5m',
          firstAt: new Date(firstMs).toISOString(),
          lastAt: new Date(lastMs).toISOString(),
          summary: `帳號 ${acc} 改名/搬移 ${total} 筆（改副檔名 ${totalExtChanged} 筆，比例 ${Math.round(extRatio * 100)}%，門檻 ≥ ${limit}）`,
          evidenceSummary: { opCount: total, extChanged: totalExtChanged, extChangedRatio: Number(extRatio.toFixed(3)), topExtTo: extToAll.slice(0, 5), shares: shares.slice(0, 10), ips: ips.slice(0, 5), windowsMerged: grp.length },
          dataComplete: true,
          incompleteReasons: [],
        });
      }
    }
  }

  // ===== NF-2: 5 分鐘大量 delete =====
  {
    const limit = th('NF-2');
    const byAccBucket = new Map<string, { bucket: number; account: string; host: string; ips: Set<string>; shares: Set<string>; opCount: number; uniqPaths: number }>();
    for (const r of input.file5m) {
      if (r.action !== 'delete') continue;
      if (!r.account) continue;
      const ak = normAccKey(r.account);
      if (serviceSet.has(ak)) continue;
      const k = `${ak}\0${r.bucket}`;
      let cur = byAccBucket.get(k);
      if (!cur) {
        cur = { bucket: r.bucket, account: r.account, host: r.host, ips: new Set(), shares: new Set(), opCount: 0, uniqPaths: 0 };
        byAccBucket.set(k, cur);
      }
      cur.opCount += r.opCount;
      cur.uniqPaths += r.uniqPaths;
      if (r.srcIp) cur.ips.add(r.srcIp);
      if (r.share) cur.shares.add(r.share);
    }
    const triggered = new Map<string, typeof byAccBucket extends Map<string, infer V> ? V[] : never>();
    for (const e of byAccBucket.values()) {
      if (e.opCount < limit) continue;
      const ak = normAccKey(e.account);
      const arr = triggered.get(ak) ?? [];
      arr.push(e);
      triggered.set(ak, arr);
    }
    for (const entries of triggered.values()) {
      for (const grp of mergeConsecutiveBuckets(entries, FIVE_MIN_MS)) {
        const total = grp.reduce((s, x) => s + x.opCount, 0);
        const ips = [...new Set(grp.flatMap((x) => [...x.ips]))];
        const shares = [...new Set(grp.flatMap((x) => [...x.shares]))];
        const firstMs = grp[0]!.bucket;
        const lastMs = grp[grp.length - 1]!.bucket + FIVE_MIN_MS;
        const acc = grp[0]!.account;
        findings.push({
          key: makeFindingKey('NF-2', acc, firstMs),
          rule: 'NF-2',
          ruleId: 'NAS_MASS_DELETE',
          category: 'file',
          title: '短時間大量刪除檔案',
          severity: 'high',
          subjectType: 'account',
          subject: acc,
          host: grp[0]!.host,
          account: acc,
          srcIp: ips[0] ?? '',
          share: shares[0] ?? '',
          count: total,
          threshold: limit,
          window: '5m',
          firstAt: new Date(firstMs).toISOString(),
          lastAt: new Date(lastMs).toISOString(),
          summary: `帳號 ${acc} 刪除 ${total} 筆檔案（共用資料夾：${shares.slice(0, 3).join(', ') || '未知'}，門檻 ≥ ${limit}）`,
          evidenceSummary: { opCount: total, shares: shares.slice(0, 10), ips: ips.slice(0, 5), windowsMerged: grp.length },
          dataComplete: true,
          incompleteReasons: [],
        });
      }
    }
  }

  // ===== NF-6: 非上班時段 1 小時內大量檔案操作(delete / rename / move / read) =====
  {
    const limit = th('NF-6');
    const sensHourSet = new Set<string>();
    for (const s of input.sensitiveFileHours ?? []) {
      sensHourSet.add(`${normAccKey(s.account)}\0${s.hour}`);
    }
    const byAccHour = new Map<string, { bucket: number; account: string; host: string; ips: Set<string>; shares: Set<string>; opCount: number; hasSensitive: boolean }>();
    for (const r of input.file5m) {
      if (r.action !== 'delete' && r.action !== 'rename' && r.action !== 'move' && r.action !== 'read') continue;
      if (!r.account) continue;
      if (!isOffHours(r.bucket, config.offHours)) continue;
      const ak = normAccKey(r.account);
      if (serviceSet.has(ak)) continue;
      const hour = Math.floor(r.bucket / HOUR_MS) * HOUR_MS;
      const k = `${ak}\0${hour}`;
      let cur = byAccHour.get(k);
      if (!cur) {
        cur = { bucket: hour, account: r.account, host: r.host, ips: new Set(), shares: new Set(), opCount: 0, hasSensitive: false };
        byAccHour.set(k, cur);
      }
      cur.opCount += r.opCount;
      if (r.srcIp) cur.ips.add(r.srcIp);
      if (r.share) {
        cur.shares.add(r.share);
        if (sensitiveSet.has(r.share.trim().toLowerCase())) cur.hasSensitive = true;
      }
      // S2: 若 nas_file_ops 標記 sensitive=1(含移入敏感共用資料夾),一樣升級為 critical
      if (sensHourSet.has(k)) cur.hasSensitive = true;
    }
    const triggered = new Map<string, typeof byAccHour extends Map<string, infer V> ? V[] : never>();
    for (const e of byAccHour.values()) {
      if (e.opCount < limit) continue;
      const ak = normAccKey(e.account);
      const arr = triggered.get(ak) ?? [];
      arr.push(e);
      triggered.set(ak, arr);
    }
    for (const entries of triggered.values()) {
      for (const grp of mergeConsecutiveBuckets(entries, HOUR_MS)) {
        const total = grp.reduce((s, x) => s + x.opCount, 0);
        const hasSensitive = grp.some((x) => x.hasSensitive);
        const ips = [...new Set(grp.flatMap((x) => [...x.ips]))];
        const shares = [...new Set(grp.flatMap((x) => [...x.shares]))];
        const firstMs = grp[0]!.bucket;
        const lastMs = grp[grp.length - 1]!.bucket + HOUR_MS;
        const acc = grp[0]!.account;
        findings.push({
          key: makeFindingKey('NF-6', acc, firstMs),
          rule: 'NF-6',
          ruleId: 'NAS_OFF_HOURS_BULK',
          category: 'file',
          title: '非上班時段大量檔案操作',
          severity: hasSensitive ? 'critical' : 'high',
          subjectType: 'account',
          subject: acc,
          host: grp[0]!.host,
          account: acc,
          srcIp: ips[0] ?? '',
          share: shares[0] ?? '',
          count: total,
          threshold: limit,
          window: '1h',
          firstAt: new Date(firstMs).toISOString(),
          lastAt: new Date(lastMs).toISOString(),
          summary: `帳號 ${acc} 於非上班時段執行 ${total} 筆檔案操作${hasSensitive ? '（涉及敏感共用資料夾）' : ''}（門檻 ≥ ${limit}）`,
          evidenceSummary: { opCount: total, sensitiveInvolved: hasSensitive, shares: shares.slice(0, 10), ips: ips.slice(0, 5), windowsMerged: grp.length },
          dataComplete: true,
          incompleteReasons: [],
        });
      }
    }
  }

  // ===== NF-7: 上班時段連續 ≥ N 分鐘(預設 30 分鐘)無檔案日誌但有其他類別事件(B3:預設停用,由 fileLogSilentEnabled 開啟) =====
  if (config.fileLogSilentEnabled && !inMaintenance && input.heat5m.length > 0) {
    const silentMins = th('NF-7');
    const needBuckets = Math.max(1, Math.ceil(silentMins / 5));
    const heatByBucket = new Map(input.heat5m.map((h) => [h.t, h]));
    const startB = Math.ceil(fromMs / FIVE_MIN_MS) * FIVE_MIN_MS;
    const endB = Math.floor(Math.min(toMs, nowMs) / FIVE_MIN_MS) * FIVE_MIN_MS;
    let streakStart: number | null = null;
    let streakCount = 0;
    let streakOtherEvents = 0;
    const flushStreak = (endMs: number) => {
      if (streakStart !== null && streakCount >= needBuckets && streakOtherEvents > 0) {
        const mins = streakCount * 5;
        findings.push({
          key: makeFindingKey('NF-7', 'nas-files', streakStart),
          rule: 'NF-7',
          ruleId: 'NAS_FILE_LOG_SILENT',
          category: 'file',
          title: '上班時段檔案日誌中斷靜默',
          severity: 'medium',
          subjectType: 'host',
          subject: 'all-nas',
          host: '',
          count: mins,
          threshold: silentMins,
          window: `${silentMins}m`,
          firstAt: new Date(streakStart).toISOString(),
          lastAt: new Date(endMs).toISOString(),
          summary: `上班時段連續 ${mins} 分鐘無檔案操作日誌（同期間其他類別事件共 ${streakOtherEvents} 筆，門檻 ≥ ${silentMins} 分鐘）`,
          evidenceSummary: { silentMinutes: mins, otherEventsInPeriod: streakOtherEvents },
          dataComplete: true,
          incompleteReasons: [],
        });
      }
      streakStart = null;
      streakCount = 0;
      streakOtherEvents = 0;
    };
    for (let b = startB; b < endB; b += FIVE_MIN_MS) {
      if (isOffHours(b, config.offHours)) {
        flushStreak(b);
        continue;
      }
      const row = heatByBucket.get(b);
      if (!row || row.fileTotal === 0) {
        if (streakStart === null) streakStart = b;
        streakCount++;
        if (row) streakOtherEvents += row.totalEvents;
      } else {
        flushStreak(b);
      }
    }
    flushStreak(endB);
  }

  // ===== NC-2 & NC-8: 本機使用者異動(N3:僅處理已有解析樣本之 user_modify;user_add 等待補樣本)與非上班時段組態異動 =====
  {
    const nc2Events = input.configEvents.filter((e) => e.action === 'user_modify');
    for (const ev of nc2Events) {
      const baseSev: NasFindingSeverity = 'medium';
      const off = isOffHours(ev.eventTime, config.offHours);
      const actor = ev.account || '(unknown)';
      const target = ev.target || '(unknown)';
      findings.push({
        key: makeFindingKey('NC-2', `${actor}:${target}`, ev.eventTime),
        rule: 'NC-2',
        ruleId: 'NAS_USER_CHANGE',
        category: 'config',
        title: '本機使用者帳號異動',
        severity: baseSev,
        subjectType: 'account',
        subject: target,
        host: ev.host,
        account: actor,
        srcIp: ev.srcIp,
        count: 1,
        threshold: 1,
        window: 'realtime',
        firstAt: new Date(ev.eventTime).toISOString(),
        lastAt: new Date(ev.eventTime).toISOString(),
        summary: `帳號 ${actor} 對本機使用者 ${target} 執行 ${ev.action}`,
        evidenceSummary: { actor, target, action: ev.action, offHours: off },
        dataComplete: true,
        incompleteReasons: [],
      });
      if (off) {
        const escalated = escalateSeverity(baseSev);
        findings.push({
          key: makeFindingKey('NC-8', `${actor}:${target}`, ev.eventTime),
          rule: 'NC-8',
          ruleId: 'NAS_OFF_HOURS_CONFIG_CHANGE',
          category: 'config',
          title: '非上班時段發生組態或權限異動',
          severity: escalated,
          subjectType: 'account',
          subject: actor,
          host: ev.host,
          account: actor,
          srcIp: ev.srcIp,
          count: 1,
          threshold: 1,
          window: 'realtime',
          firstAt: new Date(ev.eventTime).toISOString(),
          lastAt: new Date(ev.eventTime).toISOString(),
          summary: `非上班時段發生組態異動（NC-2：${actor} 異動 ${target}，嚴重度由 ${baseSev} 升為 ${escalated}）`,
          evidenceSummary: { sourceRule: 'NC-2', baseSeverity: baseSev, escalatedSeverity: escalated, actor, target, action: ev.action },
          dataComplete: true,
          incompleteReasons: [],
        });
      }
    }
  }

  // ===== NB-7: Syslog 靜默 ≥ 15 分鐘(維護中開關有效時略過) =====
  if (!inMaintenance) {
    const silentMins = th('NB-7');
    const silentMs = silentMins * 60_000;
    for (const h of input.hostLastReceived) {
      if (h.lastReceivedAtMs === null) continue;
      const gapMs = nowMs - h.lastReceivedAtMs;
      if (gapMs < silentMs) continue;
      const mins = Math.floor(gapMs / 60_000);
      findings.push({
        key: makeFindingKey('NB-7', h.host, h.lastReceivedAtMs),
        rule: 'NB-7',
        ruleId: 'NAS_SYSLOG_SILENT',
        category: 'backup',
        title: 'NAS Syslog 靜默中斷',
        severity: 'high',
        subjectType: 'host',
        subject: h.host,
        host: h.host,
        count: mins,
        threshold: silentMins,
        window: `${silentMins}m`,
        firstAt: new Date(h.lastReceivedAtMs).toISOString(),
        lastAt: new Date(nowMs).toISOString(),
        summary: `NAS 主機 ${h.host} 已連續 ${mins} 分鐘未收到任何 Syslog（門檻 ≥ ${silentMins} 分鐘）`,
        evidenceSummary: { host: h.host, silentMinutes: mins, lastReceivedAt: new Date(h.lastReceivedAtMs).toISOString() },
        dataComplete: true,
        incompleteReasons: [],
      });
    }
  }

  // 依嚴重度(高到低)→ 最後發生時間(新到舊)→ key 穩定排序
  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] ||
      Date.parse(b.lastAt) - Date.parse(a.lastAt) ||
      a.key.localeCompare(b.key),
  );

  return {
    findings,
    dataComplete: globalIncompleteReasons.length === 0,
    incompleteReasons: globalIncompleteReasons,
    notes: [...authNotes],
  };
}
