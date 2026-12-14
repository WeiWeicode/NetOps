/**
 * SmartIT / NaNa 唯讀查詢(AV-1;AD-VIZ-PLAN §4.2,R2):SQL Server 2019(10.10.130.190),帳號 netops_reader
 * (db_datareader + db_denydatawriter,只讀)。只經這裡的具名函式存取,SQL 是程式內常數、條件一律用參數。
 *   - 只查需要的欄位:SmartIT dbo.smartit 的 computername、userid、ip、audit_date、isdelete;
 *     NaNa dbo.Users、dbo.Functions(isMain = 1)、dbo.OrganizationUnit 的工號、姓名、部門代號、部門名稱
 *   - 兩個資料庫分開查(定序不同:SmartIT Chinese_Taiwan_Stroke_BIN、NaNa Chinese_Taiwan_Stroke_CI_AS),在程式內對應
 *   - 每次比對開一條連線、查完就關(每天一次,不常駐連線池)
 *   - 錯誤只回分類過的訊息(不帶主機回傳的原文、帳號與密碼);原始錯誤放 cause 給日誌
 * 個資(姓名、部門)不寫日誌。
 */
import sql from 'mssql';
import type { NanaPerson, SmartItRow } from '../../modules/ip-names/smartit.js';

export interface SmartItDbConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  smartitDb: string;
  nanaDb: string;
  /**
   * TLS:預設加密連線(encrypt)但不驗證伺服器憑證(trustServerCertificate)——該主機用 SQL Server 自簽憑證,
   * 沒有公司 CA 可驗;加密可防被動竊聽,但不防中間人。主機換成公司 CA 簽發的憑證後設 SMARTIT_DB_TRUST_SERVER_CERT=0
   */
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** 連線逾時(毫秒) */
  connectTimeoutMs: number;
  /** 單一查詢逾時(毫秒) */
  requestTimeoutMs: number;
}

export class SmartItDbError extends Error {
  constructor(
    /** 分類:連不上 / 登入失敗 / 逾時 / 查詢失敗 */
    readonly reason: 'connect' | 'login' | 'timeout' | 'query',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SmartItDbError';
  }
}

export interface SmartItSource {
  /** 讀 SmartIT 全部電腦(含已刪除的列;是否有效由核心判斷)與這些工號的 NaNa 人員 */
  fetch(): Promise<{ rows: SmartItRow[]; people: NanaPerson[] }>;
}

/** SmartIT 最多讀幾列(約 400 台,含已刪除的列;超過視為異常,不比對,security-auditor L1) */
export const MAX_SMARTIT_ROWS = 50_000;

/** 只讀需要的欄位;NVARCHAR 轉字串,isdelete 原樣交給核心判斷;多讀一列用來判斷是否超過上限 */
const SMARTIT_SQL = `SELECT TOP (${MAX_SMARTIT_ROWS + 1}) CAST(computername AS NVARCHAR(200)) AS computername, CAST(userid AS NVARCHAR(100)) AS userid,
  CAST(ip AS NVARCHAR(64)) AS ip, CAST(audit_date AS NVARCHAR(20)) AS audit_date, CAST(isdelete AS NVARCHAR(10)) AS isdelete
FROM dbo.smartit`;

/**
 * NaNa 查詢:工號以參數 @id0..@idN 傳入(SQL 只有參數名稱由程式產生,內容都是參數)。
 * 不用 STRING_SPLIT:它需要資料庫相容性層級 ≥ 130,舊系統資料庫不一定符合(code-reviewer #1)
 */
const NANA_SQL = (n: number) => `SELECT u.id AS employee_id, u.userName AS user_name, o.id AS dept_code, o.organizationUnitName AS dept_name
FROM dbo.Users u
JOIN dbo.Functions f ON f.occupantOID = u.OID AND f.isMain = 1
JOIN dbo.OrganizationUnit o ON o.OID = f.organizationUnitOID
WHERE u.id IN (${Array.from({ length: n }, (_, i) => `@id${i}`).join(', ')})`;

/** 一次查詢最多帶幾個工號(SmartIT 約 400 台);每批參數數(SQL Server 上限 2100) */
const MAX_IDS = 5000;
const BATCH = 500;

function classify(err: unknown): SmartItDbError {
  const code = String((err as { code?: string })?.code ?? '');
  if (code === 'ELOGIN') return new SmartItDbError('login', 'SmartIT 資料庫登入失敗(帳號、密碼或權限)', { cause: err });
  if (code === 'ETIMEOUT') return new SmartItDbError('timeout', 'SmartIT 資料庫連線或查詢逾時', { cause: err });
  if (code === 'ESOCKET' || code === 'ECONNCLOSED' || code === 'EINSTLOOKUP') return new SmartItDbError('connect', '連不上 SmartIT 資料庫', { cause: err });
  return new SmartItDbError('query', 'SmartIT 資料庫查詢失敗', { cause: err });
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** 每次查詢開一條連線、查完就關(SmartIT / NaNa 共用;端點頁 SI-1 也用) */
export type SmartItQuery = <T>(database: string, run: (req: sql.Request) => Promise<sql.IResult<T>>) => Promise<T[]>;

export function createSmartItQuery(cfg: SmartItDbConfig): SmartItQuery {
  const connect = (database: string) =>
    new sql.ConnectionPool({
      server: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database,
      connectionTimeout: cfg.connectTimeoutMs,
      requestTimeout: cfg.requestTimeoutMs,
      pool: { max: 1, min: 0, idleTimeoutMillis: 1000 },
      options: {
        encrypt: cfg.encrypt,
        trustServerCertificate: cfg.trustServerCertificate,
        // 唯讀意圖(有 AlwaysOn 唯讀複本時走複本;沒有也不影響)
        readOnlyIntent: true,
        appName: 'netops-api',
      },
    }).connect();

  return async function query<T>(database: string, run: (req: sql.Request) => Promise<sql.IResult<T>>): Promise<T[]> {
    let pool: sql.ConnectionPool | null = null;
    try {
      pool = await connect(database);
      return (await run(pool.request())).recordset;
    } catch (err) {
      throw classify(err);
    } finally {
      await pool?.close().catch(() => undefined);
    }
  };
}

/** 依工號查 NaNa 姓名與主要部門(工號只取英數;以參數傳遞,每批 BATCH 個) */
export async function fetchNanaPeople(query: SmartItQuery, nanaDb: string, userIds: (string | null)[]): Promise<NanaPerson[]> {
  const ids = [...new Set(userIds.map((u) => String(u ?? '').trim().toUpperCase().replace(/^.*\\/, '').replace(/@.*$/, '')).filter((s) => /^[A-Z0-9]{1,20}$/.test(s)))].slice(0, MAX_IDS);
  const ppl: Record<string, unknown>[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    ppl.push(
      ...(await query<Record<string, unknown>>(nanaDb, (r) => {
        batch.forEach((id, j) => r.input(`id${j}`, sql.NVarChar(20), id));
        return r.query(NANA_SQL(batch.length));
      })),
    );
  }
  return ppl.map((x) => ({
    employeeId: String(x.employee_id ?? ''),
    name: String(x.user_name ?? ''),
    deptCode: String(x.dept_code ?? ''),
    deptName: String(x.dept_name ?? ''),
  }));
}

export function createSmartItSource(cfg: SmartItDbConfig): SmartItSource {
  const query = createSmartItQuery(cfg);

  return {
    async fetch() {
      const raw = await query<Record<string, unknown>>(cfg.smartitDb, (r) => r.query(SMARTIT_SQL));
      if (raw.length > MAX_SMARTIT_ROWS) throw new SmartItDbError('query', `SmartIT 資料超過 ${MAX_SMARTIT_ROWS} 列,不比對`);
      const rows: SmartItRow[] = raw.map((x) => ({
        computername: text(x.computername),
        userid: text(x.userid),
        ip: text(x.ip),
        auditDate: text(x.audit_date),
        isdelete: text(x.isdelete),
      }));
      return { rows, people: await fetchNanaPeople(query, cfg.nanaDb, rows.map((r) => r.userid)) };
    },
  };
}

/** AD 姓名 / 部門補值(AO 驗收,需求方 2026-12-11):只依工號讀 NaNa 姓名與主要部門,不讀 SmartIT */
export interface NanaPeopleSource {
  fetchPeople(employeeIds: readonly string[]): Promise<NanaPerson[]>;
}

export function createNanaPeopleSource(cfg: SmartItDbConfig): NanaPeopleSource {
  const query = createSmartItQuery(cfg);
  return {
    fetchPeople: (employeeIds) => fetchNanaPeople(query, cfg.nanaDb, [...employeeIds]),
  };
}
