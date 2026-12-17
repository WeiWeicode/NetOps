// @vitest-environment happy-dom
/**
 * NS-9 群暉 NAS 前端 5 頁、熱力圖、證據抽屜、關聯顯示、AI 預留按鈕與設定頁測試。
 * 全部使用 RFC 5737 假 IP 與假帳號，不含任何真實環境資料。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { ApiError } from '@/api/gateway';
import {
  escapeBidiChars,
  formatNasFileSize,
  formatNasMovePath,
  formatStaleClock,
  splitNasNotices,
  type NasFindingsResponse,
  type NasInsightResponse,
  type NasOverviewResponse,
  type NasRuleCatalogEntry,
  type NasSettingsResponse,
  type NasStatusResponse,
  type NasTimeHeatmapResponse,
} from '@/api/nas';
import { API, NETOPS, UI } from '@/api/perms';
import { decideGuard } from '@/composables/guard';
import { buildMenu, type MenuGroupDef, type MenuPage } from '@/composables/menu';
import EventsPage from '@/pages/nas/Events.vue';
import FindingsPage from '@/pages/nas/Findings.vue';
import HeatmapPage from '@/pages/nas/Heatmap.vue';
import NasCorrelationBadges from '@/pages/nas/NasCorrelationBadges.vue';
import OverviewPage from '@/pages/nas/Overview.vue';
import SettingsPage from '@/pages/nas/Settings.vue';
import ui from '@/ui';

const mocks = vi.hoisted(() => {
  const chartOptions: Record<string, unknown>[] = [];
  return {
    chartOptions,
    routerPush: vi.fn(),
    routerReplace: vi.fn(),
    perms: new Set<string>(),
    status: vi.fn(),
    overview: vi.fn(),
    heatmap: vi.fn(),
    events: vi.fn(),
    fileOps: vi.fn(),
    fileActivities: vi.fn(),
    findings: vi.fn(),
    findingDetail: vi.fn(),
    insight: vi.fn(),
    settings: vi.fn(),
    updateSettings: vi.fn(),
    explain: vi.fn(),
    echartsLib: {
      echarts: {
        init: () => ({
          setOption: (o: Record<string, unknown>) => chartOptions.push(o),
          showLoading: () => undefined,
          hideLoading: () => undefined,
          resize: () => undefined,
          on: () => undefined,
          dispose: () => undefined,
          getZr: () => ({ refreshImmediately: () => undefined }),
        }),
        format: { encodeHTML: (s: string) => String(s) },
      },
      buildTheme: () => ({}),
      themeKey: () => `${document.documentElement.dataset.theme ?? 'light'}/${document.documentElement.dataset.style ?? 'glass'}`,
      escapeHtml: (s: unknown) => String(s ?? ''),
    },
  };
});

const routeState = reactive<{ query: Record<string, string> }>({ query: {} });

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
  useRoute: () => routeState,
}));
vi.mock('@/ui/charts/echarts', () => mocks.echartsLib);
// 防禦 Vitest 5 並行執行時動態 import('./echarts') 偶發繞過別名 mock 而載入真實 echarts/core
vi.mock('echarts/core', () => ({
  ...mocks.echartsLib.echarts,
  use: () => undefined,
  registerMap: () => undefined,
}));
vi.mock('@/api/gateway', async (orig) => ({
  ...(await orig<typeof import('@/api/gateway')>()),
  can: (code: string) => mocks.perms.has(code),
  canAll: (codes: readonly string[] | undefined) => !codes || codes.every((c) => mocks.perms.has(c)),
}));
vi.mock('@/api/nas', async (orig) => {
  const actual = await orig<typeof import('@/api/nas')>();
  return {
    ...actual,
    nasApi: {
      ...actual.nasApi,
      status: mocks.status,
      overview: mocks.overview,
      heatmap: mocks.heatmap,
      events: mocks.events,
      fileOps: mocks.fileOps,
      fileActivities: mocks.fileActivities,
      findings: mocks.findings,
      findingDetail: mocks.findingDetail,
      insight: mocks.insight,
      settings: mocks.settings,
      updateSettings: mocks.updateSettings,
    },
  };
});
vi.mock('@/api/ai', async (orig) => {
  const actual = await orig<typeof import('@/api/ai')>();
  return {
    ...actual,
    ai: {
      ...actual.ai,
      explain: mocks.explain,
    },
  };
});

function setAdminPerms() {
  mocks.perms.clear();
  for (const p of [
    NETOPS.app,
    NETOPS.nasOverview,
    NETOPS.nasHeatmap,
    NETOPS.nasEvents,
    NETOPS.nasFindings,
    NETOPS.nasSettings,
    UI.nasOverviewAi,
    UI.nasEventsExport,
    UI.nasFindingsIncident,
    UI.nasSettingsEdit,
    API.nasRead,
    API.nasLogRead,
    API.nasSettingsWrite,
    API.incidentWrite,
    API.aiUse,
  ]) {
    mocks.perms.add(p);
  }
}

function setViewerPerms() {
  mocks.perms.clear();
  for (const p of [NETOPS.app, NETOPS.nasOverview, NETOPS.nasHeatmap, API.nasRead]) {
    mocks.perms.add(p);
  }
}

const emptyListStatus = (): NasSettingsResponse['listStatus'] => ({
  sensitiveShares: { key: 'sensitiveShares', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NF-6'], degradedBehavior: '未設定時不升級 critical' },
  adminAccounts: { key: 'adminAccounts', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NA-6'], degradedBehavior: '未設定時 NA-6 不執行' },
  serviceAccounts: { key: 'serviceAccounts', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NF-1'], degradedBehavior: '無白名單' },
  itAdminIps: { key: 'itAdminIps', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NA-6'], degradedBehavior: '不降級' },
  allowedPackages: { key: 'allowedPackages', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NB-5'], degradedBehavior: '僅記 info' },
  expectedBackupJobs: { key: 'expectedBackupJobs', configured: false, count: 0, status: 'unset', label: '未設定', affectedRules: ['NB-4'], degradedBehavior: '不執行' },
});

const sixStatusRules = (): NasRuleCatalogEntry[] => [
  {
    code: 'NA-1',
    id: 'NAS_BRUTE_FORCE_ACCOUNT',
    category: 'auth',
    title: '單一帳號短時間大量登入失敗',
    window: '5m',
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: 'DSM 登入失敗(0x0015)已啟用；AD 4625/4771 關聯預設關閉',
    currentThreshold: 10,
    configStatus: 'not-required',
    effectiveStatus: 'active',
    statusLabel: '部分啟用（AD 對應待實測）',
    missingLists: [],
  },
  {
    code: 'NF-1',
    id: 'NAS_MASS_RENAME',
    category: 'file',
    title: '短時間大量檔案改名 / 搬移',
    window: '5m',
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: ['serviceAccounts'],
    currentThreshold: 200,
    configStatus: 'unset',
    effectiveStatus: 'degraded',
    statusLabel: '啟用（清單未設定，降級）',
    missingLists: ['serviceAccounts'],
  },
  {
    code: 'NF-7',
    id: 'NAS_FILE_LOG_SILENT',
    category: 'file',
    title: '上班時段檔案日誌中斷靜默',
    window: '30m',
    defaultSeverity: 'medium',
    subjectType: 'host',
    sampleStatus: 'ready',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '檔案日誌只收 Move / Delete / Rename（NQ26），30 分鐘沒有檔案日誌是常態',
    currentThreshold: 30,
    configStatus: 'not-required',
    effectiveStatus: 'disabled',
    statusLabel: '停用',
    missingLists: [],
  },
  {
    code: 'NA-6',
    id: 'NAS_ADMIN_LOGIN',
    category: 'auth',
    title: '管理員帳號登入 DSM / SSH',
    window: 'realtime',
    defaultSeverity: 'high',
    subjectType: 'account',
    sampleStatus: 'partial',
    requiredLists: ['adminAccounts'],
    optionalLists: ['itAdminIps'],
    currentThreshold: 1,
    configStatus: 'unset',
    effectiveStatus: 'disabled-unset',
    statusLabel: '未設定（不執行）',
    missingLists: ['adminAccounts', 'itAdminIps'],
  },
  {
    code: 'NA-4',
    id: 'NAS_AUTOBLOCK',
    category: 'auth',
    title: 'DSM 自動封鎖觸發',
    window: 'realtime',
    defaultSeverity: 'high',
    subjectType: 'src_ip',
    sampleStatus: 'pending-sample',
    requiredLists: [],
    optionalLists: [],
    missingSampleNote: '待取得樣本',
    currentThreshold: 1,
    configStatus: 'not-required',
    effectiveStatus: 'pending-sample',
    statusLabel: '待樣本',
    missingLists: [],
  },
  {
    code: 'NF-3',
    id: 'NAS_MASS_WRITE',
    category: 'file',
    title: '短時間跨多資料夾大量寫入 / 建立檔案',
    window: '5m',
    defaultSeverity: 'medium',
    subjectType: 'account',
    sampleStatus: 'no-source',
    requiredLists: [],
    optionalLists: ['serviceAccounts'],
    missingSampleNote: '依 NQ26 不收集 Write / Create',
    currentThreshold: 1000,
    configStatus: 'unset',
    effectiveStatus: 'no-source',
    statusLabel: '不收集（需求方決定不開）',
    missingLists: ['serviceAccounts'],
  },
];

const sampleStatus = (): NasStatusResponse => ({
  generatedAt: '2026-12-16T02:00:00.000Z',
  redisAvailable: true,
  maintenance: { active: false, until: null },
  hosts: [
    {
      host: 'TEST-NAS',
      lastReceivedAt: '2026-12-16T01:59:00.000Z',
      silentMinutes: 1,
      silentAlert: false,
      received: 120,
      receivedEvents: 40,
      receivedFiles: 80,
      truncated: 0,
      dropped: 0,
      rateLimited: 0,
      redisErrors: 0,
      connections: 1,
    },
  ],
  globalDropped: { unallowedHost: 0, malformed: 0, connLimit: 0, tlsError: 0, rateLimited: 0, redisError: 0, activeConnections: 1, lastDroppedAt: null },
  mirror: { configured: false, sent: 0, failed: 0, dropped: 0, retried: 0, queuedItems: 0, queuedBytes: 0, updatedAt: null },
  ingest: {
    state: 'ok',
    lagAlert: false,
    maxOldestAgeMs: 200,
    failing: 0,
    insertFailures: 0,
    lastInsertAt: '2026-12-16T01:59:30.000Z',
    aliveAt: '2026-12-16T01:59:55.000Z',
    heartbeatUpdatedAt: '2026-12-16T01:59:55.000Z',
    streams: {
      events: { pending: 0, oldestAgeMs: 0, inserted: 40, parseErrors: 0, gapCount: 0, lagMs: 100 },
      files: { pending: 0, oldestAgeMs: 0, inserted: 80, readStageInserted: 0, parseErrors: 0, gapCount: 0, lagMs: 100 },
    },
    recentGaps: [],
    archive: { enabled: false, state: null, lastRunAt: null, lastOkDay: null, nasPending: 0, lastError: null },
  },
});

const sampleOverview = (): NasOverviewResponse => ({
  generatedAt: '2026-12-16T02:00:00.000Z',
  from: '2026-12-15T10:00:00+08:00',
  to: '2026-12-16T10:00:00+08:00',
  hours: 24,
  kpi: {
    totalEvents: 40,
    failLogins: 12,
    autoblocks: 1,
    adminLogins: 2,
    configChanges: 3,
    backupIssues: 0,
    fileTotal: 150,
    fileDelete: 50,
    fileRename: 100,
    fileWrite: 0,
    fileRead: 0,
  },
  byCategory: { auth: 30, config: 3, backup: 0, system: 7, other: 0 },
  trend: [
    {
      t: '2026-12-16T09:00:00+08:00',
      totalEvents: 20,
      failLogins: 10,
      autoblocks: 0,
      adminLogins: 1,
      configChanges: 1,
      backupIssues: 0,
      fileTotal: 60,
      fileDelete: 20,
      fileRename: 40,
      fileWrite: 0,
      fileRead: 0,
    },
  ],
  topFindings: [
    {
      rule: 'NA-1',
      ruleId: 'NAS_BRUTE_FORCE_ACCOUNT',
      category: 'auth',
      title: '單一帳號短時間大量登入失敗',
      severity: 'high',
      count: 12,
      firstAt: '2026-12-16T01:00:00.000Z',
      lastAt: '2026-12-16T01:05:00.000Z',
    },
  ],
  statusSummary: { redisAvailable: true, ingestState: 'ok', lagAlert: false, hostCount: 1, silentAlert: false, maintenanceActive: false },
  listStatus: emptyListStatus(),
  coverage: { since: '2026-12-15T00:00:00+08:00', eventsRetentionDays: 3, fileOpsRetentionDays: 2 },
  dataComplete: true,
  incompleteReasons: [],
});

const sampleInsight = (overrides: Partial<NasInsightResponse> = {}): NasInsightResponse => ({
  generatedAt: '2026-12-16T04:00:00.000Z',
  from: '2026-12-15T12:00:00+08:00',
  to: '2026-12-16T12:00:00+08:00',
  granularity: '5m',
  tab: 'all',
  retention: { eventsDays: 3, fileOpsDays: 2 },
  dataComplete: true,
  incompleteReasons: [],
  files: {
    granularity: '5m',
    totals: { delete: 50, rename: 30, move: 20, total: 100 },
    trend: [{ t: '2026-12-16T10:00:00+08:00', delete: 50, rename: 30, move: 20, total: 100 }],
    topAccounts: {
      all: [{ account: 'GSMCTW\\emp01', displayName: '測試員工一', department: '財務部', externalDomain: false, delete: 50, rename: 30, move: 20, total: 100 }],
      delete: [{ account: 'GSMCTW\\emp01', displayName: '測試員工一', department: '財務部', externalDomain: false, delete: 50, rename: 30, move: 20, total: 100 }],
      rename: [],
      move: [],
    },
    departmentsAvailable: true,
    departmentsNotice: null,
    topDepartments: [
      { department: '財務部', delete: 50, rename: 30, move: 20, total: 100, accountCount: 1 },
      { department: '未對應', delete: 0, rename: 5, move: 5, total: 10, accountCount: 1 },
    ],
    topShares: [{ share: 'Finance-Test', delete: 50, rename: 30, move: 20, total: 100 }],
    coverage: { earliest: '2026-12-14T00:00:00+08:00', outOfRetention: false },
    dataComplete: true,
    incompleteReasons: [],
  },
  ransomware: {
    granularity: '5m',
    totals: { totalRenameMove: 200, extChangedOther: 40, extChangedTmpSwap: 120, otherRatioPct: 20, allRatioPct: 80 },
    trend: [{ t: '2026-12-16T10:00:00+08:00', totalRenameMove: 200, extChangedOther: 40, extChangedTmpSwap: 120, otherRatioPct: 20, allRatioPct: 80 }],
    topExtTo: {
      other: [{ extTo: 'locked', count: 40, distinctAccounts: 1, distinctShares: 1 }],
      tmpSwap: [{ extTo: 'tmp', count: 120, distinctAccounts: 4, distinctShares: 2 }],
    },
    topAccounts: {
      other: [{ account: 'GSMCTW\\emp01', displayName: '測試員工一', department: '財務部', extChanged: 40, totalRenameMove: 160, ratioPct: 25, firstAt: '2026-12-16T02:00:00.000Z', lastAt: '2026-12-16T02:05:00.000Z' }],
      tmpSwap: [{ account: 'GSMCTW\\emp02', displayName: '測試員工二', department: '業務部', extChanged: 120, totalRenameMove: 140, ratioPct: 85.7, firstAt: '2026-12-16T02:00:00.000Z', lastAt: '2026-12-16T02:05:00.000Z' }],
    },
    coverage: { earliest: '2026-12-15T18:00:00+08:00', outOfRetention: true, retentionDays: 2 },
    dataComplete: true,
    incompleteReasons: [],
  },
  access: {
    granularity: '5m',
    totals: { shareAccess: 90, loginOk: 12, loginFail: 5 },
    trend: [{ t: '2026-12-16T10:00:00+08:00', shareAccess: 90, loginOk: 12, loginFail: 5 }],
    topShares: [{ share: 'Finance-Test', count: 90, distinctAccounts: 6 }],
    topShareAccounts: [{ account: 'GSMCTW\\emp01', displayName: '測試員工一', department: '財務部', externalDomain: false, count: 60, distinctIps: 1 }],
    topSourceIps: [{ srcIp: '192.0.2.10', total: 70, shareAccess: 60, loginOk: 5, loginFail: 5, computerName: 'PC-TEST-01', department: '財務部', deviceUser: '測試員工一' }],
    loginFail: {
      total: 5,
      topIps: [{ srcIp: '192.0.2.10', total: 5, shareAccess: 0, loginOk: 0, loginFail: 5, computerName: 'PC-TEST-01', department: '財務部' }],
      topAccounts: [{ account: 'GSMCTW\\emp01', displayName: '測試員工一', department: '財務部', externalDomain: false, count: 5, distinctIps: 1 }],
    },
    externalDomainAccounts: [{ account: 'WHOLESUN\\ext01', domain: 'WHOLESUN', total: 15, shareAccess: 12, loginOk: 3, loginFail: 0, lastAt: '2026-12-16T02:01:00.000Z' }],
    coverage: { earliest: '2026-12-14T00:00:00+08:00', outOfRetention: false, retentionDays: 3 },
    dataComplete: true,
    incompleteReasons: [],
  },
  quality: {
    hourlyVolume: [{ t: '2026-12-16T10:00:00+08:00', totalEvents: 80, fileTotal: 150 }],
    findingsSummary: {
      total: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      byRule: [{ rule: 'NA-1', ruleId: 'NAS_BRUTE_FORCE_ACCOUNT', title: '單一帳號短時間大量登入失敗', severity: 'high', count: 1 }],
      windowClamped: false,
    },
    receiveStatus: {
      ...sampleStatus(),
      hosts: [{ ...sampleStatus().hosts[0]!, dropped: 3986, rateLimited: 3986 }],
      hostDroppedTotal: 3986,
      hostRateLimitedTotal: 3986,
      hostTruncatedTotal: 0,
      globalDroppedTotal: 0,
      hasHostDropWarning: true,
    },
    dataComplete: true,
    incompleteReasons: [],
  },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.chartOptions.length = 0;
  routeState.query = {};
  localStorage.clear();
  sessionStorage.clear();
  setAdminPerms();
  mocks.status.mockResolvedValue(sampleStatus());
  mocks.overview.mockResolvedValue(sampleOverview());
  mocks.insight.mockResolvedValue(sampleInsight());
});

afterEach(() => {
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-style');
});

describe('NS-9 純函式與權限守衛', () => {
  it('Addendum #2/#3/#5/#6 輔助函式正確處理負數大小、搬移路徑、stale 時間與資料不完整分流', () => {
    expect(formatNasFileSize(-1)).toBe('未知');
    expect(formatNasFileSize(-99)).toBe('未知');
    expect(formatNasFileSize(null)).toBe('未知');
    expect(formatNasFileSize(0)).toBe('0 B');
    expect(formatNasFileSize(2048)).toBe('2.0 KB');

    expect(formatNasMovePath('/Finance/a.docx', '/Finance/b.docx')).toBe('/Finance/a.docx → /Finance/b.docx');
    expect(formatNasMovePath('/Finance/a.docx', '')).toBe('/Finance/a.docx');

    expect(formatStaleClock('2026-12-16T01:35:00.000Z')).toBe('09:35');

    // NS-10 §3.1: notes 欄位（dataComplete=true 且 incompleteReasons=[]）歸為 info hints，不標示資料不完整
    const notesOnly = splitNasNotices({ dataComplete: true, incompleteReasons: [], notes: ['AD 4625/4771 對應預設關閉'] });
    expect(notesOnly.incomplete).toBe(false);
    expect(notesOnly.warnings).toEqual([]);
    expect(notesOnly.hints).toEqual(['AD 4625/4771 對應預設關閉']);

    // Addendum #2 相容：dataComplete=true 但舊版 incompleteReasons 非空 → 仍歸 hints
    const hintOnly = splitNasNotices({ dataComplete: true, incompleteReasons: ['AD 4625/4771 對應預設關閉'] });
    expect(hintOnly.incomplete).toBe(false);
    expect(hintOnly.warnings).toEqual([]);
    expect(hintOnly.hints).toEqual(['AD 4625/4771 對應預設關閉']);

    const warnOnly = splitNasNotices({ dataComplete: false, incompleteReasons: ['規則輸入超過上限'] });
    expect(warnOnly.incomplete).toBe(true);
    expect(warnOnly.warnings).toEqual(['規則輸入超過上限']);
  });

  it('NQ8 權限分層與選單新名稱/排序：admin 見 5 頁（分析儀表板第 2 順位），viewer 只見總覽與熱力圖，進分析儀表板/事件/設定導向 /403', () => {
    const groups: MenuGroupDef[] = [{ key: 'nas', code: 'netops.group.nas', title: '群暉 NAS', icon: 'server' }];
    const pages: MenuPage[] = [
      { path: '/nas/overview', group: 'nas', title: '總覽', icon: 'server', permission: NETOPS.nasOverview, requires: [API.nasRead] },
      { path: '/nas/findings', group: 'nas', title: '分析儀表板', icon: 'dashboard', permission: NETOPS.nasFindings, requires: [API.nasRead, API.nasLogRead] },
      { path: '/nas/heatmap', group: 'nas', title: '熱力圖', icon: 'activity', permission: NETOPS.nasHeatmap, requires: [API.nasRead] },
      { path: '/nas/events', group: 'nas', title: '事件查詢', icon: 'search', permission: NETOPS.nasEvents, requires: [API.nasRead, API.nasLogRead] },
      { path: '/nas/settings', group: 'nas', title: '設定', icon: 'settings', permission: NETOPS.nasSettings, requires: [API.nasLogRead] },
    ];
    setAdminPerms();
    const adminMenu = buildMenu(groups, pages, {
      can: (c) => mocks.perms.has(c),
      menuOf: () => undefined,
      hasIcon: (name): name is string => Boolean(name),
    });
    expect(adminMenu[0]?.children.map((x) => x.title)).toEqual(['總覽', '分析儀表板', '熱力圖', '事件查詢', '設定']);
    expect(adminMenu[0]?.children.map((x) => x.path)).toEqual(['/nas/overview', '/nas/findings', '/nas/heatmap', '/nas/events', '/nas/settings']);

    setViewerPerms();
    const menu = buildMenu(groups, pages, {
      can: (c) => mocks.perms.has(c),
      menuOf: () => undefined,
      hasIcon: (name): name is string => Boolean(name),
    });
    expect(menu[0]?.children.map((x) => x.title)).toEqual(['總覽', '熱力圖']);
    expect(menu[0]?.children.map((x) => x.path)).toEqual(['/nas/overview', '/nas/heatmap']);

    const dEvents = decideGuard({
      me: { emp: 'V001', name: '檢視者', permissions: [...mocks.perms] } as never,
      matched: [{}, { permission: NETOPS.nasEvents, requires: [API.nasRead, API.nasLogRead] }],
      path: '/nas/events',
      fromRoot: false,
      can: (c) => mocks.perms.has(c),
      pageFirstTab: () => '/nas/events',
      firstAllowed: () => '/nas/overview',
    });
    expect(dEvents).toEqual({ kind: 'redirect', to: '/403' });
  });
});

describe('NS-9 頁面掛載、XSS 防護、Addendum #1–#6、四種主題與 reduced-motion', () => {
  it('總覽頁：NQ26 不顯示 write / read KPI；四種主題與 prefers-reduced-motion 正常；AI 後端未提供顯示「AI 功能尚未提供」', async () => {
    // 模擬 prefers-reduced-motion: reduce
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );

    const combos: [string, string][] = [
      ['light', 'glass'],
      ['light', 'flat'],
      ['dark', 'glass'],
      ['dark', 'flat'],
    ];
    for (const [theme, style] of combos) {
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.style = style;
      const w = mount(OverviewPage, { global: { plugins: [ui] } });
      await flushPromises();
      expect(w.text()).toContain('檔案刪除');
      expect(w.text()).toContain('改名 / 搬移');
      expect(w.text()).not.toContain('檔案寫入');
      expect(w.text()).not.toContain('檔案讀取');
      w.unmount();
    }
    // prefers-reduced-motion 關閉 ECharts 動畫
    expect(mocks.chartOptions.some((o) => o.animation === false)).toBe(true);

    // AI 按鈕呼叫 nas-insight，後端未提供（400 VALIDATION_FAILED）→ 顯示「AI 功能尚未提供」
    mocks.explain.mockRejectedValueOnce(new ApiError(400, 'VALIDATION_FAILED', 'body/kind must be equal to one of the allowed values', 'req-ai-1'));
    const wAi = mount(OverviewPage, { global: { plugins: [ui] } });
    await flushPromises();
    const aiBtn = wAi.findAll('button').find((b) => b.text().includes('AI 摘要'));
    expect(aiBtn).toBeTruthy();
    await aiBtn!.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('AI 功能尚未提供');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    wAi.unmount();

    // viewer 看不到 AI 按鈕與「檢視全部發現」按鈕
    setViewerPerms();
    const wViewer = mount(OverviewPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wViewer.text()).not.toContain('AI 摘要');
    expect(wViewer.text()).not.toContain('檢視全部發現');
    wViewer.unmount();
  });

  it('事件查詢頁：含 <script> / <img onerror> / javascript: 的檔名、路徑與帳號一律純文字顯示，且負數大小顯示「未知」、Move 顯示「原 → 新」', async () => {
    mocks.events.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 50,
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      retentionDays: 3,
      dataComplete: true,
      incompleteReasons: [],
    });
    mocks.fileOps.mockResolvedValue({
      items: [
        {
          time: '2026-12-16T09:30:00+08:00',
          receivedAt: '2026-12-16T01:30:00.000Z',
          host: 'TEST-NAS',
          protocol: 'smb',
          action: 'move',
          account: '<script>alert(1)</script>',
          accountType: 'local',
          srcIp: '192.0.2.10',
          share: 'Finance-Test',
          path: '/Finance-Test/<img src=x onerror=alert(1)>.xlsx',
          pathTo: '/Archive/javascript:alert(2).xlsx',
          ext: 'xlsx',
          extTo: 'xlsx',
          isDir: false,
          fileSizeBytes: -1,
          seqId: 501,
          sensitive: true,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      retentionDays: 2,
      dataComplete: true,
      incompleteReasons: [],
    });

    const w = mount(EventsPage, { global: { plugins: [ui] } });
    await flushPromises();
    const foTab = w.findAll('button').find((b) => b.text().includes('檔案操作明細'));
    await foTab!.trigger('click');
    await flushPromises();

    // DOM 不可解析出 <script> 或 <img>
    expect(w.element.querySelectorAll('script').length).toBe(0);
    expect(w.element.querySelectorAll('img').length).toBe(0);
    // 純文字保留原字樣、Move 顯示原 → 新、負數大小顯示「未知」
    expect(w.text()).toContain('<script>alert(1)</script>');
    expect(w.text()).toContain('/Finance-Test/<img src=x onerror=alert(1)>.xlsx → /Archive/javascript:alert(2).xlsx');
    expect(w.text()).toContain('未知');
    w.unmount();
  });

  it('熱力圖頁：viewer 點格子不開時段明細，admin 點格子開啟並查事件與檔案操作', async () => {
    const heatRes: NasTimeHeatmapResponse = {
      granularity: 'day',
      metric: 'all',
      date: '2026-12-16',
      from: '2026-12-16T00:00:00+08:00',
      to: '2026-12-17T00:00:00+08:00',
      bucketSeconds: 300,
      coverage: { since: '2026-12-15T00:00:00+08:00' },
      levels: { method: 'quantile', thresholds: [1, 5, 10, 20] },
      cells: [
        {
          t: '2026-12-16T09:00:00+08:00',
          v: 15,
          level: 3,
          tip: { totalEvents: 5, failLogins: 2, autoblocks: 0, adminLogins: 0, configChanges: 0, backupIssues: 0, fileTotal: 10, fileDelete: 4, fileRename: 6, fileWrite: 0, fileRead: 0 },
        },
      ],
      generatedAt: '2026-12-16T02:00:00.000Z',
    };
    mocks.heatmap.mockResolvedValue(heatRes);
    mocks.events.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, from: '', to: '', retentionDays: 3, dataComplete: true, incompleteReasons: [] });
    mocks.fileOps.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, from: '', to: '', retentionDays: 2, dataComplete: true, incompleteReasons: [] });

    // viewer 點擊格子不呼叫明細 API
    setViewerPerms();
    const wViewer = mount(HeatmapPage, { global: { plugins: [ui] } });
    await flushPromises();
    const cellV = wViewer.find('button.nas-heat__cell');
    expect(cellV.exists()).toBe(true);
    await cellV.trigger('click');
    await flushPromises();
    expect(mocks.events).not.toHaveBeenCalled();
    expect(mocks.fileOps).not.toHaveBeenCalled();
    wViewer.unmount();

    // admin 點擊格子呼叫明細 API
    setAdminPerms();
    const wAdmin = mount(HeatmapPage, { global: { plugins: [ui] } });
    await flushPromises();
    const cellA = wAdmin.find('button.nas-heat__cell');
    await cellA.trigger('click');
    await flushPromises();
    expect(mocks.events).toHaveBeenCalledTimes(1);
    expect(mocks.fileOps).toHaveBeenCalledTimes(1);
    wAdmin.unmount();
  });

  it('發現頁：Addendum #1 六種規則狀態、#2 dataComplete 判斷、#3 stale HH:mm、#4 404 重新整理按鈕與關聯顯示', async () => {
    const fRes: NasFindingsResponse = {
      generatedAt: '2026-12-16T01:45:00.000Z', // 09:45 +08:00
      from: '2026-12-15T09:45:00+08:00',
      to: '2026-12-16T09:45:00+08:00',
      stale: true,
      dataComplete: true,
      incompleteReasons: ['AD 4625/4771 對應預設關閉（提示非故障）'],
      summary: { total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 } },
      listStatus: emptyListStatus(),
      rules: sixStatusRules(),
      items: [
        {
          key: 'NA-1:user01:29950000',
          rule: 'NA-1',
          ruleId: 'NAS_BRUTE_FORCE_ACCOUNT',
          category: 'auth',
          title: '單一帳號短時間大量登入失敗',
          severity: 'high',
          subjectType: 'account',
          subject: 'user01',
          host: 'TEST-NAS',
          account: 'user01',
          srcIp: '192.0.2.20',
          count: 12,
          threshold: 10,
          window: '5m',
          firstAt: '2026-12-16T01:40:00.000Z',
          lastAt: '2026-12-16T01:44:00.000Z',
          summary: '帳號 user01 登入失敗 12 次',
          evidenceSummary: { failCount: 12 },
          correlation: {
            account: { displayName: '王小明', department: '資訊部', externalDomain: true, domain: 'WHOLESUN' },
            endpoint: { computerName: 'PC-TEST-01', userMismatch: true },
            vpn: { isVpn: true, vpnAccount: 'S99999', accountMismatch: true },
            pa: { trafficStatus: 'not-visible', trafficNote: 'PA 看不到（同網段或未經 PA）' },
          },
          dataComplete: true,
          incompleteReasons: ['AD 4625/4771 對應預設關閉'],
        },
      ],
    };
    mocks.findings.mockResolvedValue(fRes);
    mocks.findingDetail.mockRejectedValueOnce(new ApiError(404, 'NETOPS_NAS_FINDING_NOT_FOUND', '找不到發現', 'req-404'));

    const w = mount(FindingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    // 切換到第 4 頁籤「發現與接收品質」驗證既有發現頁全部功能未退化
    const qualityTab = w.findAll('button[role="tab"]').find((b) => b.text().includes('發現與接收品質'));
    expect(qualityTab).toBeTruthy();
    await qualityTab!.trigger('click');
    await flushPromises();

    // #3 stale: true → 顯示 09:45 計算的結果
    expect(w.text()).toContain('顯示的是 09:45 計算的結果');
    // #2 dataComplete === true 不顯示「資料不完整」警示，而是 info 提示
    expect(w.text()).not.toContain('資料不完整');
    expect(w.text()).toContain('AD 4625/4771 對應預設關閉（提示非故障）');
    // #1 6 種狀態全部用 statusLabel 顯示，且 pending-sample 與 no-source 樣式不同
    expect(w.text()).toContain('部分啟用（AD 對應待實測）');
    expect(w.text()).toContain('不收集（需求方決定不開）');
    expect(w.text()).toContain('待樣本');
    expect(w.text()).toContain('停用');
    expect(w.text()).toContain('未設定（不執行）');
    const pendingBadge = w.find('[data-effective-status="pending-sample"]');
    const noSourceBadge = w.find('[data-effective-status="no-source"]');
    expect(pendingBadge.exists()).toBe(true);
    expect(noSourceBadge.exists()).toBe(true);
    expect(pendingBadge.classes().join(' ')).not.toBe(noSourceBadge.classes().join(' '));

    // 關聯標籤
    expect(w.text()).toContain('王小明（資訊部）');
    expect(w.text()).toContain('外部網域帳號（WHOLESUN）');
    expect(w.text()).toContain('帳號與電腦使用者不符');
    expect(w.text()).toContain('PA 看不到（同網段或未經 PA）');

    // #4 點擊發現清單列開抽屜遇 404 → 顯示「時間窗已變動，請重新整理清單」與按鈕
    const row = w.find('[data-testid="nas-findings-table"] tbody tr');
    await row.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('時間窗已變動，請重新整理清單');
    const refreshBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('重新整理清單'));
    expect(refreshBtn).toBeTruthy();
    w.unmount();

    // 空 correlation 不渲染任何元素
    const wEmptyCorr = mount(NasCorrelationBadges, { props: { correlation: undefined }, global: { plugins: [ui] } });
    expect(wEmptyCorr.html()).toBe('<!--v-if-->');
    wEmptyCorr.unmount();
  });

  it('設定頁：無 netops.nas-settings.edit 時唯讀；有權限儲存遇 409 顯示版本衝突與重新載入按鈕', async () => {
    const sRes: NasSettingsResponse = {
      version: 2,
      source: 'file',
      updatedAt: '2026-12-16T01:00:00.000Z',
      updatedBy: { emp: 'S90001', name: '測試網管' },
      config: {
        sensitiveShares: [],
        adminAccounts: [],
        serviceAccounts: [],
        itAdminIps: [],
        allowedPackages: [],
        expectedBackupJobs: [],
        offHours: { startHour: 20, endHour: 7, holidays: [] },
        thresholds: { 'NA-1': 10, 'NF-7': 30 },
        ransomNotePatterns: ['README*.txt'],
        maintenanceUntil: null,
        clockSkewSec: 120,
        adCorrelationEnabled: false,
        fileLogSilentEnabled: false,
      },
      listStatus: emptyListStatus(),
      ruleCatalog: sixStatusRules(),
      history: [{ version: 1, updatedAt: '2026-12-15T10:00:00.000Z', updatedBy: { emp: 'S90001', name: '測試網管' }, archivedAt: '2026-12-16T01:00:00.000Z' }],
    };
    mocks.settings.mockResolvedValue(sRes);

    // 1. 缺 netops.nas-settings.edit → 唯讀模式
    mocks.perms.delete(UI.nasSettingsEdit);
    const wRo = mount(SettingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wRo.text()).toContain('唯讀檢視模式');
    expect(wRo.findAll('button').some((b) => b.text().includes('儲存設定'))).toBe(false);
    wRo.unmount();

    // 2. 有編輯權限但 PUT 回 409 → 顯示版本衝突與重新載入按鈕
    setAdminPerms();
    mocks.updateSettings.mockRejectedValueOnce(
      new ApiError(409, 'NETOPS_NAS_SETTINGS_VERSION_CONFLICT', '設定已被其他人修改', 'req-409', { currentVersion: 3 }),
    );
    const wEdit = mount(SettingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wEdit.text()).toContain('AD 4625 / 4771 / 4776 對應');
    expect(wEdit.text()).toContain('NF-7 檔案日誌靜默偵測');
    const saveBtn = wEdit.findAll('button').find((b) => b.text().includes('儲存設定'));
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    await flushPromises();
    expect(wEdit.text()).toContain('設定版本衝突（409）');
    expect(wEdit.text()).toContain('v3');
    wEdit.unmount();
  }, 15_000);

  it('分析儀表板（/nas/findings）：4 頁籤掛載切換、目前區間可見、暫存檔互換區分、部門失敗警告、主機丟棄警示與零內部代號', async () => {
    mocks.findings.mockResolvedValue({
      generatedAt: '2026-12-16T04:00:00.000Z',
      from: '2026-12-15T12:00:00+08:00',
      to: '2026-12-16T12:00:00+08:00',
      stale: false,
      dataComplete: true,
      incompleteReasons: [],
      summary: { total: 1, bySeverity: { critical: 1, high: 0, medium: 0, low: 0, info: 0 } },
      listStatus: emptyListStatus(),
      rules: [],
      items: [
        {
          key: 'NF-1:emp01:1',
          rule: 'NF-1',
          ruleId: 'NAS_MASS_RENAME',
          category: 'file',
          title: '短時間大量檔案改名 / 搬移',
          severity: 'critical',
          subjectType: 'account',
          subject: 'GSMCTW\\emp01',
          host: 'TEST-NAS',
          account: 'GSMCTW\\emp01',
          srcIp: '192.0.2.10',
          share: 'Finance-Test',
          count: 250,
          threshold: 200,
          window: '5m',
          firstAt: '2026-12-16T02:00:00.000Z',
          lastAt: '2026-12-16T02:05:00.000Z',
          summary: '帳號 GSMCTW\\emp01 改名 250 筆',
          evidenceSummary: {},
          dataComplete: true,
          incompleteReasons: [],
        },
      ],
    });

    // 模擬 AD 部門對應失敗（頁籤 A 應顯示警告而非 0）
    const insData = sampleInsight();
    insData.files!.departmentsAvailable = false;
    insData.files!.departmentsNotice = 'AD 目錄查詢失敗或逾時（ad-directory-unavailable）';
    insData.files!.topDepartments = [];
    insData.files!.dataComplete = false;
    insData.files!.incompleteReasons = ['AD 目錄查詢失敗或逾時（ad-directory-unavailable）'];
    mocks.insight.mockResolvedValue(insData);

    const w = mount(FindingsPage, { global: { plugins: [ui] } });
    await flushPromises();

    // 1. 預設開啟頁籤 A「檔案操作」，目前區間隨時可見，不含內部代號 NQ26 / D50
    const tabs = w.findAll('button[role="tab"]');
    expect(tabs.map((t) => t.text().replace(/\s+/g, ''))).toEqual(['檔案操作', '勒索軟體監看', '存取與登入', '發現與接收品質丟棄']);
    expect(tabs[0]!.attributes('aria-selected')).toBe('true');
    expect(w.find('[data-testid="nas-active-range"]').text()).toContain('目前區間：');
    expect(w.text()).toContain('無法對應部門');
    expect(w.text()).toContain('Finance-Test');
    expect(w.text()).not.toContain('NQ26');
    expect(w.text()).not.toContain('D50');

    // 2. 切到頁籤 B「勒索軟體監看」：預設看其他改副檔名(.locked)，切暫存檔互換看到 .tmp，並呈現 NF-1 發現
    await tabs[1]!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('.locked');
    expect(w.text()).toContain('NF-1');
    const tmpBtn = w.findAll('button').find((b) => b.text().includes('暫存檔互換'));
    expect(tmpBtn).toBeTruthy();
    await tmpBtn!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('.tmp');

    // 3. 切到頁籤 C「存取與登入」：外部網域帳號與電腦名稱對照，不出現讀取/寫入圖表
    await tabs[2]!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('WHOLESUN\\ext01');
    expect(w.text()).toContain('PC-TEST-01');
    expect(w.text()).not.toContain('檔案讀取');
    expect(w.text()).not.toContain('檔案寫入');

    // 4. 切到頁籤 D「發現與接收品質」：主機丟棄 3,986 顯示明確警告（即使全域丟棄為 0），且前端畫面零內部代號
    await tabs[3]!.trigger('click');
    await flushPromises();
    expect(w.text()).toContain('偵測到 NAS 主機層級日誌丟棄');
    expect(w.text()).toContain('3,986');
    expect(w.text()).not.toContain('NQ26');
    expect(w.text()).not.toContain('D50');
    w.unmount();
  });

  it('NS-11 P2 事件查詢頁：顯示目前區間、一鍵清除區間與 route.query 變更自動重置殘留條件', async () => {
    mocks.events.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 50,
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      retentionDays: 3,
      dataComplete: true,
      incompleteReasons: [],
    });
    mocks.fileOps.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 50,
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      retentionDays: 3,
      dataComplete: true,
      incompleteReasons: [],
    });

    // 模擬從分析儀表板下鑽帶入 tab=file-ops + from/to + share
    routeState.query = {
      tab: 'file-ops',
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      share: 'Finance-Test',
    };
    const w = mount(EventsPage, { global: { plugins: [ui] } });
    await flushPromises();

    expect(mocks.fileOps).toHaveBeenCalledTimes(1);
    expect(mocks.fileOps.mock.calls[0]?.[0]).toMatchObject({
      from: '2026-12-15T10:00:00+08:00',
      to: '2026-12-16T10:00:00+08:00',
      share: 'Finance-Test',
    });
    expect(w.find('[data-testid="nas-events-active-range"]').text()).toContain('目前區間：');
    const clearBtn = w.findAll('button').find((b) => b.text().includes('清除區間'));
    expect(clearBtn).toBeTruthy();

    // 點擊「清除區間」應清掉 from/to 並重新查詢
    await clearBtn!.trigger('click');
    await flushPromises();
    expect(mocks.fileOps).toHaveBeenCalledTimes(2);
    expect(mocks.fileOps.mock.calls[1]?.[0]?.from).toBeUndefined();
    expect(mocks.fileOps.mock.calls[1]?.[0]?.to).toBeUndefined();

    // 模擬透過側邊選單切回 /nas/events（route.query 變為空）→ 重置為預設 events 頁籤且無殘留 share/from/to
    routeState.query = {};
    await flushPromises();
    expect(mocks.events).toHaveBeenCalled();
    const lastEvArgs = mocks.events.mock.calls.at(-1)?.[0];
    expect(lastEvArgs?.from).toBeUndefined();
    expect(lastEvArgs?.to).toBeUndefined();
    w.unmount();
  });

  it('NS-11 P3 總覽頁顯示主機丟棄警示且無內部代號；設定頁註明 AD 4776 且無內部代號', async () => {
    const st = sampleStatus();
    st.hosts[0]!.dropped = 3986;
    st.hosts[0]!.rateLimited = 3986;
    mocks.status.mockResolvedValue(st);
    const wOv = mount(OverviewPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wOv.text()).toContain('偵測到 NAS 主機層級日誌丟棄');
    expect(wOv.text()).toContain('3,986');
    expect(wOv.text()).not.toContain('NQ26');
    wOv.unmount();

    mocks.settings.mockResolvedValue({
      version: 1,
      source: 'default',
      updatedAt: null,
      updatedBy: null,
      config: {
        offHoursStart: 20,
        offHoursEnd: 7,
        holidays: [],
        clockSkewSec: 120,
        adCorrelationEnabled: false,
        fileLogSilentEnabled: false,
        maintenanceUntil: null,
        lists: {
          nasAdmins: [],
          serviceAccounts: [],
          sensitiveShares: [],
          knownOffHoursAccounts: [],
          itMgmtIps: [],
          offboardedAccounts: [],
        },
        thresholds: {},
      },
      listStatus: emptyListStatus(),
      ruleCatalog: [],
      history: [],
    });
    const wSet = mount(SettingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wSet.text()).toContain('4776');
    expect(wSet.text()).not.toContain('NQ5');
    wSet.unmount();
  });

  it('A4 + A1: 總覽頁與分析儀表板的「全域丟棄」排除 tlsError、另列連線錯誤（TLS）並顯示主機背壓狀態', async () => {
    const st = sampleStatus();
    st.globalDropped = {
      unallowedHost: 2,
      malformed: 3,
      connLimit: 0,
      tlsError: 30,
      rateLimited: 0,
      redisError: 0,
      activeConnections: 1,
      lastDroppedAt: '2026-12-16T03:40:00.000Z',
    };
    st.hosts[0] = {
      ...st.hosts[0]!,
      paused: true,
      pausedSeconds: 18.5,
      droppedBackpressureTimeout: 0,
    };
    mocks.status.mockResolvedValue(st);

    const wOv = mount(OverviewPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wOv.text()).toContain('全域丟棄：5');
    expect(wOv.text()).toContain('連線錯誤（TLS）：30');
    expect(wOv.text()).toContain('暫停中（累計 18.5 秒）');
    wOv.unmount();

    const ins = sampleInsight();
    ins.quality!.receiveStatus = {
      ...ins.quality!.receiveStatus,
      hosts: [st.hosts[0]!],
      globalDropped: st.globalDropped,
      globalDroppedTotal: 5,
      tlsErrorTotal: 30,
      hostDroppedTotal: 0,
      hostRateLimitedTotal: 0,
      hasHostDropWarning: false,
    };
    mocks.insight.mockResolvedValue(ins);
    mocks.findings.mockResolvedValue({
      generatedAt: '2026-12-16T04:00:00.000Z',
      from: '2026-12-15T12:00:00+08:00',
      to: '2026-12-16T12:00:00+08:00',
      hours: 24,
      windowClamped: false,
      stale: false,
      dataComplete: true,
      incompleteReasons: [],
      summary: { total: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 } },
      items: [],
      rules: [],
    });
    routeState.query = { tab: 'quality' };
    const wFind = mount(FindingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wFind.find('[data-testid="nas-findings-global-dropped"]').text()).toContain('全域丟棄：5');
    expect(wFind.find('[data-testid="nas-findings-tls-error"]').text()).toContain('連線錯誤（TLS）：30');
    expect(wFind.text()).toContain('暫停中（累計 18.5 秒）');
    wFind.unmount();
  });

  it('MR-B (B1–B4): Unicode 方向控制字元轉可見 [U+202E] 防反轉、總覽/儀表板顯示建立與危險程式檔圖表、設定頁分組編輯', async () => {
    // 1. B2 方向控制字元跳脫純函式
    expect(escapeBidiChars('報價單\u202efdp.exe')).toBe('報價單[U+202E]fdp.exe');
    // 2026-12-17:顯示時跳脫全部 Bidi_Control(嵌入 / 標記字元也會改變排列)
    expect(escapeBidiChars('a\u202Bb\u202Cc\u200Ed\u200Fe\u061Cf\u202Ag')).toBe('a[U+202B]b[U+202C]c[U+200E]d[U+200F]e[U+061C]f[U+202A]g');
    expect(formatNasMovePath('/Finance/a\u202e.exe', '/Finance/b\u2066.pdf')).toBe('/Finance/a[U+202E].exe → /Finance/b[U+2066].pdf');

    // 2. B1 總覽頁獨立顯示「檔案建立」KPI
    const ov = sampleOverview();
    ov.kpi.fileCreate = 88;
    mocks.overview.mockResolvedValue(ov);
    const wOv = mount(OverviewPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wOv.text()).toContain('檔案建立');
    expect(wOv.text()).toContain('88');
    wOv.unmount();

    // 3. B1 + B2 + B3 分析儀表板：Tab A 顯示「建立」與「建立的危險 / 程式檔」卡片；Tab D 證據抽屜將 U+202E 顯示為 [U+202E]
    const ins = sampleInsight();
    ins.files!.totals.create = 35;
    ins.files!.createdRiskFiles = {
      byExt: [
        { ext: 'exe', count: 2, distinctAccounts: 1, distinctShares: 1, kind: 'dangerous' },
        { ext: 'py', count: 33, distinctAccounts: 1, distinctShares: 1, kind: 'code' },
      ],
      topAccounts: [
        { account: 'GSMCTW\\t000001', displayName: '測試員', department: '研發部', count: 35, topExts: ['py', 'exe'], shares: ['Dev'] },
      ],
    };
    mocks.insight.mockResolvedValue(ins);
    mocks.findings.mockResolvedValue({
      generatedAt: '2026-12-16T04:00:00.000Z',
      from: '2026-12-15T12:00:00+08:00',
      to: '2026-12-16T12:00:00+08:00',
      stale: false,
      dataComplete: true,
      incompleteReasons: [],
      summary: { total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 } },
      listStatus: emptyListStatus(),
      rules: sixStatusRules(),
      items: [
        {
          key: 'NF-8:t000001:1',
          rule: 'NF-8',
          ruleId: 'NAS_DANGEROUS_FILE_CREATE',
          category: 'file',
          title: '建立危險類型檔案',
          severity: 'high',
          subjectType: 'account',
          subject: 'GSMCTW\\t000001',
          host: 'TEST-NAS',
          account: 'GSMCTW\\t000001',
          srcIp: '192.0.2.10',
          share: 'Finance-Test',
          count: 1,
          threshold: 1,
          window: '15m',
          firstAt: '2026-12-16T02:00:00.000Z',
          lastAt: '2026-12-16T02:00:00.000Z',
          summary: '帳號建立危險檔案（原因：方向控制字元）',
          evidenceSummary: { reasons: ['方向控制字元'] },
          dataComplete: true,
          incompleteReasons: [],
        },
      ],
    });
    mocks.findingDetail.mockResolvedValue({
      finding: {
        key: 'NF-8:t000001:1',
        rule: 'NF-8',
        ruleId: 'NAS_DANGEROUS_FILE_CREATE',
        category: 'file',
        title: '建立危險類型檔案',
        severity: 'high',
        subjectType: 'account',
        subject: 'GSMCTW\\t000001',
        host: 'TEST-NAS',
        account: 'GSMCTW\\t000001',
        srcIp: '192.0.2.10',
        share: 'Finance-Test',
        count: 1,
        threshold: 1,
        window: '15m',
        firstAt: '2026-12-16T02:00:00.000Z',
        lastAt: '2026-12-16T02:00:00.000Z',
        summary: '帳號建立危險檔案（原因：方向控制字元）',
        evidenceSummary: { reasons: ['方向控制字元'] },
        dataComplete: true,
        incompleteReasons: [],
      },
      evidence: {
        events: [],
        activities: [],
        fileOps: [
          {
            time: '2026-12-16T02:00:00.000Z',
            receivedAt: '2026-12-16T02:00:01.000Z',
            host: 'TEST-NAS',
            protocol: 'smb',
            action: 'create',
            account: 'GSMCTW\\t000001',
            accountType: 'ad',
            srcIp: '192.0.2.10',
            share: 'Finance-Test',
            path: '/Finance-Test/invoice\u202efdp.exe',
            pathTo: '',
            ext: 'exe',
            extTo: '',
            isDir: false,
            fileSizeBytes: 1024,
            seqId: 9,
            sensitive: false,
            dataComplete: true,
            incompleteReasons: [],
          },
        ],
      },
      dataComplete: true,
      incompleteReasons: [],
    });

    const wIns = mount(FindingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wIns.find('[data-testid="nas-created-risk-files-card"]').text()).toContain('建立的危險 / 程式檔');
    expect(wIns.find('[data-testid="nas-created-risk-files-card"]').text()).toContain('.py, .exe');

    const qualityTab = wIns.findAll('button[role="tab"]')[3]!;
    await qualityTab.trigger('click');
    await flushPromises();
    expect(wIns.text()).toContain('32 條偵測規則狀態目錄');
    const row = wIns.find('[data-testid="nas-findings-table"] tbody tr');
    await row.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('/Finance-Test/invoice[U+202E]fdp.exe');
    expect(document.body.textContent?.includes('\u202e')).toBe(false);
    wIns.unmount();

    // 4. B4 設定頁顯示新分組清單與白話用途說明，儲存時帶回所有新欄位
    mocks.settings.mockResolvedValue({
      version: 1,
      source: 'default',
      updatedAt: null,
      updatedBy: null,
      config: {
        sensitiveShares: [],
        adminAccounts: [],
        serviceAccounts: [],
        itAdminIps: [],
        allowedPackages: [],
        expectedBackupJobs: [],
        offHours: { startHour: 20, endHour: 7, holidays: [] },
        thresholds: { 'NF-8': 20, 'NF-9': 500 },
        ransomNotePatterns: ['*README*.txt'],
        dangerousExtensions: ['exe', 'ps1'],
        hashLeakExtensions: ['scf', 'url'],
        countOnlyExtensions: ['lnk'],
        dangerousAllowShares: ['IT-Installers'],
        codeFileExtensions: ['js', 'py'],
        packageDirMarkers: ['node_modules/'],
        codeBurstEnabled: true,
        maintenanceUntil: null,
        clockSkewSec: 120,
        adCorrelationEnabled: false,
        fileLogSilentEnabled: false,
      },
      listStatus: emptyListStatus(),
      ruleCatalog: [],
      history: [],
    });
    mocks.updateSettings.mockImplementation(async (body) => ({
      version: body.version + 1,
      source: 'file',
      updatedAt: '2026-12-16T04:00:00.000Z',
      updatedBy: { emp: 'T000001', name: '網管' },
      config: body as unknown as NasSettingsResponse['config'],
      listStatus: emptyListStatus(),
      ruleCatalog: [],
      history: [],
    }));
    const wSet = mount(SettingsPage, { global: { plugins: [ui] } });
    await flushPromises();
    expect(wSet.text()).toContain('危險類型副檔名（NF-8）');
    expect(wSet.text()).toContain('NTLM 雜湊外洩副檔名（NF-8）');
    expect(wSet.text()).toContain('危險檔案豁免共用資料夾（NF-8）');
    expect(wSet.text()).toContain('勒索信檔名特徵（NF-4）');
    expect(wSet.text()).toContain('程式 / 套件檔副檔名');
    expect(wSet.text()).toContain('套件目錄標記');
    expect(wSet.text()).toContain('NF-9 大量程式 / 套件檔建立提示');
    const saveBtn = wSet.findAll('button').find((b) => b.text().includes('儲存設定'))!;
    await saveBtn.trigger('click');
    await flushPromises();
    expect(mocks.updateSettings).toHaveBeenCalledTimes(1);
    expect(mocks.updateSettings.mock.calls[0]?.[0]).toMatchObject({
      dangerousExtensions: ['exe', 'ps1'],
      hashLeakExtensions: ['scf', 'url'],
      countOnlyExtensions: ['lnk'],
      dangerousAllowShares: ['IT-Installers'],
      codeFileExtensions: ['js', 'py'],
      packageDirMarkers: ['node_modules/'],
      codeBurstEnabled: true,
    });
    wSet.unmount();
  }, 15_000);
});
