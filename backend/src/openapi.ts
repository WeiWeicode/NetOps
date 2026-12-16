/**
 * OpenAPI 根層設定(Gateway BACKEND-GUIDE.md §6.1):x-gateway 與 x-permissions 必填。
 * 每個 operation 的 operationId、summary、description、x-permission、x-gherkin 寫在各路由的 schema。
 */
import type { SwaggerOptions } from '@fastify/swagger';

/** 路由 schema 可用的 Gateway 擴充欄位(BACKEND-GUIDE.md §6.1),由 @fastify/swagger 原樣輸出到 operation */
declare module 'fastify' {
  interface FastifySchema {
    /** 權限代碼(例 netops.pa.read)、authenticated(登入即可)或 public(免登入,需 IT 核准) */
    'x-permission'?: string;
    /** 行為規格:Gherkin 場景文字(zh-TW 關鍵字),存入 gw.api_route.gherkin */
    'x-gherkin'?: string;
    'x-audit-level'?: 'none' | 'meta' | 'body';
    'x-cache-ttl'?: number;
    'x-cache-scope'?: 'shared' | 'user';
    'x-timeout-ms'?: number;
    'x-gateway-path'?: string;
    'x-rate-limit'?: string;
  }
}

/** 系統代碼:對外前綴 /api/netops(ARCHITECTURE D1) */
export const SYSTEM_CODE = 'netops';

/**
 * 本服務的 API 權限代碼與中文名稱;Gateway 匯入時不存在者一併建立(kind 省略 = api)。
 * 讀 / 寫分開,讀取以 .read 結尾(ARCHITECTURE §5)。畫面節點由 deploy/gateway-rbac.yaml 登記(D1),以 includes 綁定這些權限。
 * 新權限預設沒有人擁有,由系統負責人在 GigaItApp 指派(D15)。
 */
export const PERMISSIONS = [
  { code: 'netops.ping.read', name: 'NetOps 連線驗證:查詢' },
  { code: 'netops.pa-realtime.read', name: 'NetOps PA 即時監控:查詢' },
  // 測試區手動開關(暫停 / 繼續收集器;只給 netops-admin)
  { code: 'netops.pa-realtime.write', name: 'NetOps PA 即時監控:測試區暫停 / 繼續收集器' },
  { code: 'netops.pa.read', name: 'NetOps PA 防火牆:查詢' },
  { code: 'netops.pa-log.read', name: 'NetOps PA Log 明細:查詢' },
  // C5:PA 精準查詢(XML API log、Session Browser);只給 netops-admin(CQ7,按鈕 netops.pa-live.query)
  { code: 'netops.pa-query.read', name: 'NetOps PA 精準查詢:查詢' },
  { code: 'netops.ftp.read', name: 'NetOps FTP Log 檔案:查詢' },
  { code: 'netops.ftp.write', name: 'NetOps FTP Log 檔案:同步與管理' },
  { code: 'netops.ad.read', name: 'NetOps AD 事件:查詢' },
  { code: 'netops.ad-log.read', name: 'NetOps AD Log 明細:查詢' },
  { code: 'netops.kb.read', name: 'NetOps 知識庫:查詢' },
  { code: 'netops.kb.write', name: 'NetOps 知識庫:編輯' },
  // A1:AI 分析、問答(呼叫模型,不寫資料;2026-11-05 決定給 netops-admin、netops-viewer,D25 維持一個權限)
  { code: 'netops.ai.use', name: 'NetOps AI 分析與問答:使用' },
  // AC3:IP 對照表(姓名、部門屬個資;兩個都只給 netops-admin,例外同 D31)。PA 各 API 附帶的名稱沿用各 API 原本的權限
  { code: 'netops.ip-name.read', name: 'NetOps IP 對照表:查詢與匯出' },
  { code: 'netops.ip-name.write', name: 'NetOps IP 對照表:編輯與匯入' },
  // SG-1:網段設定(戰情室內部網段;只給 netops-admin,SEGMENT-SETTINGS-PLAN §6 Q1)
  { code: 'netops.segment.read', name: 'NetOps 網段設定:查詢與預覽' },
  { code: 'netops.segment.write', name: 'NetOps 網段設定:編輯' },
  // PR-2:PA 安全規則(讀:admin、viewer;手動重新整理只給 admin,WARROOM-DIRECTION-POLICY-PLAN §3.3)
  { code: 'netops.pa-policy.read', name: 'NetOps PA 安全規則:查詢' },
  { code: 'netops.pa-policy.refresh', name: 'NetOps PA 安全規則:手動重新整理' },
  // TS-2:PA 威脅特徵碼(讀:admin、viewer;手動重新整理只給 admin,THREAT-SIGNATURE-PLAN §7、TS-Q9)
  { code: 'netops.pa-signature.read', name: 'NetOps PA 威脅特徵碼:查詢' },
  { code: 'netops.pa-signature.refresh', name: 'NetOps PA 威脅特徵碼:手動重新整理' },
  // IR-1:事件處理紀錄(讀:admin、viewer;寫:只給 admin,INCIDENT-REPORT-PLAN §3.8、§5)
  { code: 'netops.incident.read', name: 'NetOps 事件處理紀錄:查詢' },
  { code: 'netops.incident.write', name: 'NetOps 事件處理紀錄:建立與處理' },
  // RP-1 / RP-2:管理報告(讀:admin、viewer;寫:只給 admin,INCIDENT-REPORT-PLAN §4.6、§5)
  { code: 'netops.report.read', name: 'NetOps 管理報告:查詢' },
  { code: 'netops.report.write', name: 'NetOps 管理報告:編輯、發布與每日統計回補' },
  // SI-1 ~ SI-3:SmartIT 端點資訊(只給 admin;含姓名、部門,docs/SMARTIT-PLAN.md §7)
  { code: 'netops.endpoint.read', name: 'NetOps SmartIT 端點資訊:查詢與匯出' },
  { code: 'netops.endpoint-mark.write', name: 'NetOps SmartIT 端點資訊:標記電腦' },
  // P7 ~ P9:SmartIT 端點稽核(K1 獨立權限,只給 admin)
  { code: 'netops.endpoint-audit.read', name: 'NetOps SmartIT 端點稽核:查詢與匯出' },
  // VP-3:VPN 使用紀錄(統計與個人明細分兩層,docs/VPN-REPORT-PLAN.md §7)
  { code: 'netops.vpn.read', name: 'NetOps VPN 使用紀錄:統計查詢' },
  { code: 'netops.vpn-session.read', name: 'NetOps VPN 使用紀錄:個人明細與匯出' },
  // AO-2c:AD 網域物件與目錄同步(只給 admin;含姓名、部門、群組成員,docs/AD-OBJECT-VPN-PLAN.md §8)
  { code: 'netops.ad-object.read', name: 'NetOps AD 網域物件與同步狀態:查詢' },
  { code: 'netops.ad-object.write', name: 'NetOps AD 網域物件:立即同步與設定' },
  // KB-1b:Windows 更新 KB 目錄與狀態標記(只給 admin;避開既有知識庫 netops.kb.*,docs/WINUPDATE-KB-PLAN.md §9)
  { code: 'netops.kb-catalog.read', name: 'NetOps Windows 更新 KB 目錄:查詢與匯出' },
  { code: 'netops.kb-catalog.write', name: 'NetOps Windows 更新 KB 目錄:標記狀態與更新目錄' },
  // NS-8:群暉 NAS Syslog(docs/NAS-SYSLOG-PLAN.md §6.2、NQ8:viewer 只看總覽與熱力圖計數;明細、發現、設定、匯出只給 admin)
  { code: 'netops.nas.read', name: 'NetOps 群暉 NAS 總覽與熱力圖:查詢' },
  { code: 'netops.nas-log.read', name: 'NetOps 群暉 NAS 事件明細、發現與設定:查詢與匯出' },
  { code: 'netops.nas-settings.write', name: 'NetOps 群暉 NAS 監控設定:編輯' },
];

/** project:開發專案(package.json gateway.project,由 SDK loadGatewayEnv 讀取) */
export function swaggerOptions(serviceCode: string, project: string): SwaggerOptions {
  const extensions = { 'x-gateway': { upstream: serviceCode, system: SYSTEM_CODE, project }, 'x-permissions': PERMISSIONS };
  return { openapi: { openapi: '3.0.3', info: { title: 'NetOps 資訊網通管理系統 API', version: '0.1.0' }, ...extensions } };
}
