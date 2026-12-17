/**
 * 路由(History 模式,base = /netops/;FRONTEND-GUIDE §4.2):
 *   第一層:選單群組(MENU_GROUPS,BFF 代碼 netops.group.*;ARCHITECTURE §5)
 *   第二層:功能頁(TabbedPage),meta 定義標題與 Tab;MENU_PAGES 由這裡的路由產生,另加一般連結(D11)
 *   第三層:Tab = 子路由(重新整理停在同一個 Tab)(目前各頁都只有單一內容,需要時加入 meta.tabs)
 * 守衛(同入口網與 GigaItApp;FRONTEND-GUIDE §7.4):
 *   BFF 無法連線 → /unavailable;未登入 → 入口網 /login?redirect=/netops/...;
 *   沒有 netops.app.access → 整頁導回入口網 /?denied=netops(不可停在本系統造成迴圈);
 *   任一層缺少 meta.permission(選單 / Tab)或 meta.requires(API 讀取權限)→ 同頁第一個可看的 Tab,否則 /403(判斷在 composables/guard.ts)。
 *   前端只是體驗,BFF 一定會再以 API 權限檢查。
 */
import { redirectToLogin } from '@giganexus/web-kit';
import { createRouter, createWebHistory, type RouteMeta, type RouteRecordRaw } from 'vue-router';
import { can, canAll, menuOf } from './api/gateway';
import { API, NETOPS } from './api/perms';
import { decideGuard } from './composables/guard';
import { buildMenu, type MenuGroupDef, type MenuPage } from './composables/menu';
import { ensureMe } from './composables/session';
import { LINKS } from './config/links';
import AppLayout from './layouts/AppLayout.vue';
import TabbedPage from './layouts/TabbedPage.vue';
import { hasIcon } from './ui/icons';

declare module 'vue-router' {
  interface RouteMeta {
    /** 該頁需要的 API 讀取權限(全部具備才可進入) */
    requires?: readonly string[];
    title?: string;
    /** 英文副標(頁首 eyebrow) */
    subtitle?: string;
    description?: string;
    icon?: string;
    /** 功能頁所屬的選單群組(MENU_GROUPS.key) */
    group?: string;
    tab?: string;
    tabs?: { label: string; to: string; icon?: string; permission?: string }[];
  }
}

export const MENU_GROUPS: readonly MenuGroupDef[] = [
  { key: 'firewall', code: 'netops.group.firewall', title: '防火牆 PA-560', icon: 'shield' },
  { key: 'ad', code: 'netops.group.ad', title: 'AD 網域', icon: 'gateway' },
  // SI-4:SmartIT 端點資訊(AD 網域與事件與報告之間;需求方 2026-12-08)
  { key: 'smartit', code: 'netops.group.smartit', title: 'SmartIT 端點資訊', icon: 'monitor' },
  // NS-8 / NS-9:群暉 NAS Syslog(sort 23,SmartIT 與事件與報告之間)
  { key: 'nas', code: 'netops.group.nas', title: '群暉 NAS', icon: 'server' },
  { key: 'ops', code: 'netops.group.ops', title: '事件與報告', icon: 'ticket' },
  { key: 'knowledge', code: 'netops.group.knowledge', title: '網通設定', icon: 'book-open' },
  // 只放一般連結,不在 BFF 登記(沒有可授予的節點;有應用權限即可看到)
  { key: 'other', code: 'netops.group.other', title: '其他系統', icon: 'external' },
];

/** 已改寫的頁面(單一內容) */
const page = (component: NonNullable<RouteRecordRaw['component']>): RouteRecordRaw => ({ path: '', component });

interface PageDef {
  path: string;
  meta: Required<Pick<RouteMeta, 'permission' | 'title' | 'subtitle' | 'icon' | 'group'>> & Pick<RouteMeta, 'requires' | 'description'>;
  /** 單一內容(沒有 Tab;子路由 path '') */
  view: RouteRecordRaw;
}

/** 功能頁(ARCHITECTURE §5 權限草案;選單順序同舊版 src/router/menu.js) */
const PAGES: PageDef[] = [
  {
    // R1:防火牆群組最上方(PA-LIVE-PLAN §8)
    path: 'firewall/live',
    meta: {
      permission: NETOPS.paLive,
      requires: [API.paRealtime],
      title: '即時監控',
      subtitle: 'PA-560 Live',
      icon: 'radio',
      group: 'firewall',
      description: '設備狀態、即時排行與最新 log(TRAFFIC 明細 1 小時、其他 2 天;更早的看 Log 明細查詢);資料停止更新時會明確標示',
    },
    view: page(() => import('./pages/firewall/Live.vue')),
  },
  {
    path: 'firewall/dashboard',
    meta: {
      permission: NETOPS.paDashboard,
      requires: [API.paRead],
      title: '流量總覽',
      subtitle: 'PA-560 Traffic',
      icon: 'shield-check',
      group: 'firewall',
      description: 'TRAFFIC log 的流量統計、排行與趨勢;點排行或長條帶條件到明細查詢',
    },
    view: page(() => import('./pages/firewall/Dashboard.vue')),
  },
  {
    // V-b1:畫面由 Gemini 在 V-b2 組裝(HANDOFF-GEMINI-VIZ §3.1);選單排序以 BFF 為準(gateway-rbac.yaml sort 12)
    path: 'firewall/heatmap',
    meta: {
      permission: NETOPS.paHeatmap,
      requires: [API.paRead],
      title: '活動熱力圖',
      subtitle: 'PA-560 Heatmap',
      icon: 'activity',
      group: 'firewall',
      description: '年 / 月 / 日熱力圖(威脅等級、總流量、阻擋數);點格子看該時段明細',
    },
    view: page(() => import('./pages/firewall/Heatmap.vue')),
  },
  {
    // V-b1:畫面由 Gemini 在 V-b2 組裝(HANDOFF-GEMINI-VIZ §3.3);sort 15。ECharts 只在這頁動態載入(D40)
    path: 'firewall/insight',
    meta: {
      permission: NETOPS.paInsight,
      requires: [API.paRead],
      title: '分析儀表板',
      subtitle: 'PA-560 Insight',
      icon: 'dashboard',
      group: 'firewall',
      description: '流量與安全威脅圖表(趨勢、桑基圖、Top 10、國家地圖);點圖表看該時段明細',
    },
    view: page(() => import('./pages/firewall/Insight.vue')),
  },
  {
    path: 'firewall/events',
    meta: {
      permission: NETOPS.paEvents,
      requires: [API.paRead],
      title: '安全事件',
      subtitle: 'PA-560 Events',
      icon: 'shield-alert',
      group: 'firewall',
      description: 'TRAFFIC 以外的 log:威脅、URL 過濾、資料過濾、WildFire、解密、GlobalProtect、User-ID',
    },
    view: page(() => import('./pages/firewall/Events.vue')),
  },
  {
    // PR-2 / PR-4(WARROOM-DIRECTION-POLICY-PLAN §3.3、§3.5):清單、變更紀錄、排序檢查、規則圖四個分頁在頁面內切換
    path: 'firewall/policies',
    meta: {
      permission: NETOPS.paPolicyPage,
      requires: [API.paPolicyRead],
      title: '安全規則',
      subtitle: 'PA-560 Security Policy',
      icon: 'shield',
      group: 'firewall',
      description: 'PA-560 安全規則(依 PA 比對順序)、物件展開、命中數、變更紀錄與規則圖;收集器每 30 分鐘讀一次,只讀不改',
    },
    view: page(() => import('./pages/firewall/Policies.vue')),
  },
  {
    // TS-2 / TS-4(THREAT-SIGNATURE-PLAN §1.2、§5、§7):清單、版本差異、命中比對、規則覆蓋、AI 摘要五個分頁在頁面內切換
    path: 'firewall/signatures',
    meta: {
      permission: NETOPS.paSignaturePage,
      requires: [API.paSignatureRead],
      title: '威脅特徵碼',
      subtitle: 'PA-560 Threat Signatures',
      icon: 'fingerprint',
      group: 'firewall',
      description: 'PA-560 本機弱點與間諜軟體特徵清單、內容版本差異、命中比對、規則覆蓋缺口與 AI 摘要',
    },
    view: page(() => import('./pages/firewall/Signatures.vue')),
  },
  {
    path: 'firewall/search',
    meta: {
      permission: NETOPS.paSearch,
      requires: [API.paLogRead],
      title: 'Log 明細查詢',
      subtitle: 'PA-560 Log Search',
      icon: 'search',
      group: 'firewall',
      description: '查 ClickHouse 的 TRAFFIC log 明細(保留 30 天)並匯出;送出後在背景查詢(ARCHITECTURE D6)',
    },
    view: page(() => import('./pages/firewall/Search.vue')),
  },
  {
    path: 'firewall/files',
    meta: {
      permission: NETOPS.paFiles,
      requires: [API.ftpRead],
      title: 'FTP Log 檔案',
      subtitle: 'PA-560 FTP Files',
      icon: 'folder',
      group: 'firewall',
      description: 'FTP 上的 PA log 與分析狀態(每日對帳與補漏用);FTP 唯讀,刪除只刪本系統的分析結果',
    },
    view: page(() => import('./pages/firewall/Files.vue')),
  },
  {
    path: 'firewall/ask',
    meta: {
      permission: NETOPS.paAsk,
      requires: [API.paRead],
      title: 'AI 問答',
      subtitle: 'PA-560 AI Q&A',
      icon: 'sparkles',
      group: 'firewall',
      description: '問題寫 IP / Port,系統從防火牆 log 查出相關紀錄交給公司內部 AI 判斷(IMPL-PLAN A1)',
    },
    view: page(() => import('./pages/ai/PaAsk.vue')),
  },
  {
    // VP-4:VPN 使用紀錄(GlobalProtect 連線統計、明細、人員時間軸、登入失敗;權限分兩層,docs/VPN-REPORT-PLAN.md §5、§7)
    path: 'firewall/vpn',
    meta: {
      permission: NETOPS.vpnPage,
      requires: [API.vpnRead],
      title: 'VPN 使用紀錄',
      subtitle: 'PA-560 GlobalProtect VPN',
      icon: 'globe',
      group: 'firewall',
      description: 'GlobalProtect VPN 使用人數、時數、同時在線、來源地區、個人連線紀錄、人員時間軸與登入失敗分析',
    },
    view: page(() => import('./pages/firewall/Vpn.vue')),
  },
  {
    // AV-4:AD 分析儀表板(儀表板 C1–C11 + 熱力圖;sort 5,含姓名、部門個資只給網管;ECharts 只在這頁動態載入,D40)
    path: 'ad/insight',
    meta: {
      permission: NETOPS.adInsight,
      requires: [API.adRead],
      title: 'AD 分析儀表板',
      subtitle: 'AD Insight',
      icon: 'dashboard',
      group: 'ad',
      description: 'AD 登入失敗、帳號鎖定、特權異動圖表與活動熱力圖;點擊圖表下鑽或檢視時段明細',
    },
    view: page(() => import('./pages/ad/Insight.vue')),
  },
  {
    // SI-4:Windows 更新合規(SmartIT;主管要求的停止支援 / 落後 / 失敗統計與標記)
    path: 'smartit/winupdate',
    meta: {
      permission: NETOPS.winUpdatePage,
      requires: [API.endpointRead],
      title: 'Windows 更新合規',
      subtitle: 'Windows Update',
      icon: 'shield-check',
      group: 'smartit',
      description: 'SmartIT 電腦的 OS 支援期限、Windows 更新落後與失敗;可標記處理狀態',
    },
    view: page(() => import('./pages/smartit/WinUpdate.vue')),
  },
  {
    // SI-4:端點電腦基本資訊(SmartIT)
    path: 'smartit/endpoints',
    meta: {
      permission: NETOPS.endpointPage,
      requires: [API.endpointRead],
      title: '端點電腦',
      subtitle: 'Endpoints',
      icon: 'monitor',
      group: 'smartit',
      description: 'SmartIT 電腦的使用者、部門、OS、硬體、磁碟、Agent 回報與盤點時間',
    },
    view: page(() => import('./pages/smartit/Endpoints.vue')),
  },
  {
    // P7–P9:端點稽核(K1 獨立頁面與權限,只給網管)
    path: 'smartit/audit',
    meta: {
      permission: NETOPS.endpointAuditPage,
      requires: [API.endpointAuditRead],
      title: '端點稽核',
      subtitle: 'Endpoint Audit',
      icon: 'shield-alert',
      group: 'smartit',
      description: 'SmartIT USB / 周邊異動、軟體安裝與移除、外傳檔案統計排行(不含內容)、軟體授權盤點',
    },
    view: page(() => import('./pages/smartit/Audit.vue')),
  },
  {
    path: 'ad/events',
    meta: {
      permission: NETOPS.adEvents,
      requires: [API.adRead],
      title: 'AD 事件總覽',
      subtitle: 'AD Events',
      icon: 'activity',
      group: 'ad',
      description: '網域控制站每天匯出的事件統計、帳號與特權異動;點選帶條件到明細查詢',
    },
    view: page(() => import('./pages/ad/Events.vue')),
  },
  {
    // AO-3:AD 網域物件(OU 樹、物件清單、明細抽屜、健康檢查;只給網管,docs/AD-OBJECT-VPN-PLAN.md §7、§8)
    path: 'ad/objects',
    meta: {
      permission: NETOPS.adObjectPage,
      requires: [API.adObjectRead],
      title: '網域物件',
      subtitle: 'AD Objects',
      icon: 'users',
      group: 'ad',
      description: 'AD 網域使用者、群組、電腦與 OU 目錄快照、VPN 群組設定、異動歷史與健康檢查盤點',
    },
    view: page(() => import('./pages/ad/Objects.vue')),
  },
  {
    path: 'ad/search',
    meta: {
      permission: NETOPS.adSearch,
      requires: [API.adLogRead],
      title: 'Log 明細查詢',
      subtitle: 'AD Log Search',
      icon: 'search',
      group: 'ad',
      description: '已匯入的 AD 事件(Security / System / 目錄服務 / DNS)依時間與條件查詢並匯出',
    },
    view: page(() => import('./pages/ad/Search.vue')),
  },
  {
    path: 'ad/files',
    meta: {
      permission: NETOPS.adFiles,
      requires: [API.ftpRead],
      title: 'FTP Log 檔案',
      subtitle: 'AD FTP Files',
      icon: 'folder',
      group: 'ad',
      description: 'DC 每天匯出到 FTP 的 AD 事件檔與匯入狀態;FTP 唯讀',
    },
    view: page(() => import('./pages/ad/Files.vue')),
  },
  {
    path: 'ad/ask',
    meta: {
      permission: NETOPS.adAsk,
      requires: [API.adRead],
      title: 'AI 問答',
      subtitle: 'AD AI Q&A',
      icon: 'sparkles',
      group: 'ad',
      description: '問 AD 網域控制站的事件:帳號、登入、鎖定、特權異動、DNS、Kerberos、事件 ID(IMPL-PLAN A1)',
    },
    view: page(() => import('./pages/ai/AdAsk.vue')),
  },
  // 群暉 NAS(NS-9 / NS-INSIGHT;docs/NAS-SYSLOG-PLAN.md §6.1、§6.3、NQ8):viewer 只看總覽與熱力圖計數,分析儀表板 / 事件查詢 / 設定只給網管
  {
    path: 'nas/overview',
    meta: {
      permission: NETOPS.nasOverview,
      requires: [API.nasRead],
      title: '總覽',
      subtitle: 'Synology NAS Overview',
      icon: 'server',
      group: 'nas',
      description: '群暉 NAS Syslog 接收狀態、關鍵指標、趨勢與最新偵測發現摘要',
    },
    view: page(() => import('./pages/nas/Overview.vue')),
  },
  {
    path: 'nas/findings',
    meta: {
      permission: NETOPS.nasFindings,
      requires: [API.nasRead, API.nasLogRead],
      title: '分析儀表板',
      subtitle: 'Synology NAS Insight',
      icon: 'dashboard',
      group: 'nas',
      description: '檔案操作趨勢與排行、勒索軟體監看、存取與登入、安全偵測發現與接收品質分析',
    },
    view: page(() => import('./pages/nas/Findings.vue')),
  },
  {
    path: 'nas/heatmap',
    meta: {
      permission: NETOPS.nasHeatmap,
      requires: [API.nasRead],
      title: '熱力圖',
      subtitle: 'Synology NAS Heatmap',
      icon: 'activity',
      group: 'nas',
      description: '群暉 NAS 活動熱力圖（年 / 月 / 日 / 星期 × 小時）；點格子查看該時段明細（僅網管）',
    },
    view: page(() => import('./pages/nas/Heatmap.vue')),
  },
  {
    path: 'nas/events',
    meta: {
      permission: NETOPS.nasEvents,
      requires: [API.nasRead, API.nasLogRead],
      title: '事件查詢',
      subtitle: 'Synology NAS Events',
      icon: 'search',
      group: 'nas',
      description: '群暉 NAS 驗證 / 組態 / 備份事件、檔案操作明細與 5 分鐘彙總排行查詢與 CSV 匯出',
    },
    view: page(() => import('./pages/nas/Events.vue')),
  },
  {
    path: 'nas/settings',
    meta: {
      permission: NETOPS.nasSettings,
      requires: [API.nasLogRead],
      title: '設定',
      subtitle: 'Synology NAS Settings',
      icon: 'settings',
      group: 'nas',
      description: '群暉 NAS 敏感共用資料夾、帳號與 IP 清單、規則開關、門檻、維護時段與修改歷史',
    },
    view: page(() => import('./pages/nas/Settings.vue')),
  },
  // 事件與報告群組(INCIDENT-REPORT-PLAN §3.10、§5):事件處理(IR-2)、管理報告(RP-3)
  {
    path: 'ops/incidents',
    meta: {
      permission: NETOPS.incidentPage,
      requires: [API.incidentRead],
      title: '事件處理',
      subtitle: 'Incident Response',
      icon: 'ticket',
      group: 'ops',
      description: 'PA-560 與 AD 異常事件單管理、證據快照與不可變處理時間軸',
    },
    view: page(() => import('./pages/ops/Incidents.vue')),
  },
  {
    path: 'ops/reports',
    meta: {
      permission: NETOPS.reportPage,
      requires: [API.reportRead],
      title: '管理報告',
      subtitle: 'Management Reports',
      icon: 'file-text',
      group: 'ops',
    },
    view: page(() => import('./pages/ops/Reports.vue')),
  },
  // 網通設定群組(SEGMENT-SETTINGS-PLAN §6 Q5):網段設定 → IP 對照表 → 知識庫;BFF 有 sort 時以 BFF 為準
  {
    // SG-2:選單只給網管;畫面由 Gemini 在 SG-3 組裝(composables/useSegmentSettings.ts)
    path: 'settings/segments',
    meta: {
      permission: NETOPS.segmentPage,
      requires: [API.segmentRead],
      title: '網段設定',
      subtitle: 'Network Segments',
      icon: 'gateway',
      group: 'knowledge',
      description: '戰情室右側內部網段:名稱、類型、CIDR 與儀表滿格值;儲存前可預覽近 5 分鐘的分類結果',
    },
    view: page(() => import('./pages/settings/Segments.vue')),
  },
  {
    // AC3:選單節點只給網管(netops-admin);PA 畫面的名稱看得到 PA 就看得到
    path: 'knowledge/ip-names',
    meta: {
      permission: NETOPS.ipNamePage,
      requires: [API.ipNameRead],
      title: 'IP 對照表',
      subtitle: 'IP Directory',
      icon: 'users',
      group: 'knowledge',
      description: 'IP / 網段對應的使用者、部門與設備;PA 各畫面 IP 旁會顯示名稱,Log 明細可用名稱查詢',
    },
    view: page(() => import('./pages/knowledge/IpNames.vue')),
  },
  {
    path: 'knowledge',
    meta: {
      permission: NETOPS.kbPage,
      requires: [API.kbRead],
      title: '知識庫',
      subtitle: 'Network Knowledge',
      icon: 'book-open',
      group: 'knowledge',
      description: '網通環境筆記;AI 問答與分析會自動參考;可語意搜尋、自動學習外部 IP 的擁有者'
    },
    view: page(() => import('./pages/knowledge/Knowledge.vue')),
  },
];

/** 一般連結(另開分頁;D11、D18) */
const LINK_PAGES: MenuPage[] = [
  { path: 'link:veeam', href: LINKS.veeam, group: 'other', title: 'Veeam 備份監控', icon: 'database' },
];

const shell: RouteRecordRaw = {
  path: '/',
  component: AppLayout,
  children: [
    { path: '', redirect: '/firewall/dashboard' },
    ...PAGES.map(
      (p): RouteRecordRaw => ({
        path: p.path,
        component: TabbedPage,
        meta: { ...p.meta },
        children: [p.view],
      }),
    ),
    { path: '403', component: () => import('./pages/Forbidden.vue'), meta: { title: '沒有權限' } },
    { path: ':pathMatch(.*)*', component: () => import('./pages/NotFound.vue'), meta: { title: '找不到頁面' } },
  ],
};

const routes: RouteRecordRaw[] = [
  { path: '/unavailable', component: () => import('./pages/Unavailable.vue'), meta: { public: true, title: '暫時無法連線' } },
  shell,
];

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

const pageOf = (path: string) => (shell.children ?? []).find((r) => `/${r.path}` === path);

/** 功能頁中第一個有權限的 Tab(Tab 權限 ∩ 該 Tab 子路由需要的讀取權限);沒有 Tab 定義時回頁面本身 */
function firstTab(page: RouteRecordRaw): string | null {
  const tabs = page.meta?.tabs ?? [];
  if (!tabs.length) return `/${page.path}`;
  for (const t of tabs) {
    if (t.permission && !can(t.permission)) continue;
    const child = (page.children ?? []).find((c) => `/${page.path}${c.path ? `/${c.path}` : ''}` === t.to);
    if (!child || canAll(child.meta?.requires)) return t.to;
  }
  return null;
}

const MENU_PAGES: MenuPage[] = [
  ...PAGES.map((p) => ({
    path: `/${p.path}`,
    group: p.meta.group,
    title: p.meta.title,
    icon: p.meta.icon,
    permission: p.meta.permission,
    requires: p.meta.requires,
  })),
  ...LINK_PAGES,
];
/** 側欄選單(AppLayout 使用) */
export const netopsMenus = () =>
  buildMenu(MENU_GROUPS, MENU_PAGES, {
    can,
    menuOf,
    hasIcon,
    pageVisible: (path) => {
      const rec = pageOf(path);
      return !rec || firstTab(rec) !== null;
    },
  });

/** 第一個可見的功能頁與 Tab(預設首頁沒有權限時改到這裡) */
function firstAllowed(): string | null {
  for (const p of PAGES) {
    if (can(p.meta.permission) && canAll(p.meta.requires)) {
      const t = firstTab(pageOf(`/${p.path}`)!);
      if (t) return t;
    }
  }
  return null;
}

router.beforeEach(async (to) => {
  if (to.meta.public) return true;
  let me;
  try {
    me = await ensureMe();
  } catch {
    // BFF 無法連線(非 401):顯示維護頁,不導向登入
    return { path: '/unavailable', query: { redirect: to.fullPath } };
  }
  const page = to.matched[1];
  const d = decideGuard({
    me,
    matched: to.matched.map((r) => r.meta),
    path: to.path,
    fromRoot: to.redirectedFrom?.path === '/',
    can,
    pageFirstTab: () => {
      const rec = page && pageOf(page.path);
      return rec ? firstTab(rec) : null;
    },
    firstAllowed,
  });
  if (d.kind === 'allow') return true;
  if (d.kind === 'redirect') return d.to;
  if (d.kind === 'login') redirectToLogin();
  // 回入口網並帶提示參數(不可停在本系統造成迴圈)
  else location.replace(d.url);
  return false;
});

router.afterEach((to) => {
  const pageMeta = to.matched[1]?.meta;
  const title = pageMeta?.title ?? to.meta.title;
  const groupTitle = pageMeta?.group ? MENU_GROUPS.find((g) => g.key === pageMeta.group)?.title : undefined;
  // 脫離選單群組顯示（瀏覽器分頁標題 / 歷史紀錄）時帶上群組名稱，避免「總覽 / 分析儀表板 / 設定」跨群組混淆
  const full = title
    ? groupTitle && !title.startsWith(groupTitle) && title !== groupTitle
      ? `${groupTitle} › ${title}`
      : title
    : '';
  document.title = full ? `${full} - 資訊網通管理系統` : '資訊網通管理系統';
});
