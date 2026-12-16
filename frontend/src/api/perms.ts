/**
 * 本系統的權限代碼(ARCHITECTURE §5;D1 登記到 deploy/gateway-rbac.yaml)。
 *   NETOPS:應用與選單(kind app / menu);UI:按鈕(kind button);API:netops-api 的 x-permission(BFF 檢查)
 * 頁面可見 = 選單權限 ∩ 該頁需要的 API 讀取權限(requires);按鈕權限只是體驗,BFF 一定再以 API 權限檢查。
 */
export const NETOPS = {
  app: 'netops.app.access',
  paLive: 'netops.pa-live.read',
  paDashboard: 'netops.pa-dashboard.read',
  // V-b1:活動熱力圖、分析儀表板(VIZ-RULES-DESIGN §4.8;點格子 / 圖表開時段明細要 netops.pa-log.read,節點已 includes)
  paHeatmap: 'netops.pa-heatmap.read',
  paInsight: 'netops.pa-insight.read',
  paEvents: 'netops.pa-events.read',
  paSearch: 'netops.pa-search.read',
  // PR-2 / PR-4:安全規則(清單、變更紀錄、排序檢查、規則圖)
  paPolicyPage: 'netops.pa-policy-page.read',
  // TS-2 / TS-4:威脅特徵碼(清單、版本差異、命中比對、規則覆蓋)
  paSignaturePage: 'netops.pa-signature-page.read',
  paFiles: 'netops.pa-files.read',
  // AV-4:AD 分析儀表板(儀表板 + 熱力圖;含姓名、部門個資只給網管,時段明細要 netops.ad-log.read,節點已 includes)
  adInsight: 'netops.ad-insight.read',
  adEvents: 'netops.ad-events.read',
  // AO-3:AD 網域物件(OU 樹、物件清單、健康檢查;含姓名、部門、群組成員個資只給網管)
  adObjectPage: 'netops.ad-object-page.read',
  adSearch: 'netops.ad-search.read',
  adFiles: 'netops.ad-files.read',
  // NS-8 / NS-9:群暉 NAS(總覽與熱力圖計數 viewer 可看;事件查詢、發現、設定只給網管)
  nasOverview: 'netops.nas-overview.read',
  nasHeatmap: 'netops.nas-heatmap.read',
  nasEvents: 'netops.nas-events.read',
  nasFindings: 'netops.nas-findings.read',
  nasSettings: 'netops.nas-settings.read',
  // SI-4:端點電腦、Windows 更新合規(SmartIT;含姓名、部門個資只給網管)
  endpointPage: 'netops.endpoint-page.read',
  winUpdatePage: 'netops.winupdate-page.read',
  // P7–P9:端點稽核(K1 獨立權限,只給網管)
  endpointAuditPage: 'netops.endpoint-audit-page.read',
  kbPage: 'netops.kb-page.read',
  // AC3:IP 對照表(只給網管;PA 畫面的名稱不需要這個權限)
  ipNamePage: 'netops.ip-name-page.read',
  // SG-1:網段設定(戰情室內部網段;只給網管)
  segmentPage: 'netops.segment-page.read',
  // A1:AI 問答(選單只綁該頁的讀取權限;使用 AI 由按鈕 UI.paAskUse / UI.adAskUse 綁定 netops.ai.use)
  paAsk: 'netops.pa-ask.read',
  adAsk: 'netops.ad-ask.read',
  // IR-2:事件處理頁(群組 netops.group.ops;admin + viewer 皆可看,寫入看 UI.incidentWrite)
  incidentPage: 'netops.incident-page.read',
  // RP-3:管理報告頁(群組 netops.group.ops;admin + viewer 皆可看,管理看 UI.reportManage)
  reportPage: 'netops.report-page.read',
  // VP-4:VPN 使用紀錄頁(群組 netops.group.firewall;選單只綁統計權限,個人明細看 UI.vpnPersonal)
  vpnPage: 'netops.vpn-page.read',
} as const;

export const UI = {
  paFilesManage: 'netops.pa-files.manage',
  // 測試區暫停 / 繼續收集器(只給 netops-admin;正式區 API 回 403)
  paLiveManage: 'netops.pa-live.manage',
  // C5 PA 精準查詢(XML API log、Session Browser;只給 netops-admin,CQ7)
  paLiveQuery: 'netops.pa-live.query',
  adFilesManage: 'netops.ad-files.manage',
  kbWrite: 'netops.kb-page.write',
  ipNameWrite: 'netops.ip-name-page.write',
  segmentWrite: 'netops.segment-page.write',
  // A1:netops.ai.use 不是 .read,只能由按鈕綁定(deploy/gateway-rbac.yaml)
  paAskUse: 'netops.pa-ask.use',
  adAskUse: 'netops.ad-ask.use',
  paDashboardAi: 'netops.pa-dashboard.ai',
  // AC4:熱力圖的時段明細「AI 解讀這個時段」、儀表板「AI 摘要本期異常」與其時段明細(POST /ai/explanations)
  paHeatmapAi: 'netops.pa-heatmap.ai',
  paInsightAi: 'netops.pa-insight.ai',
  // AC5:熱力圖「AI 指出異常格」與時段明細威脅列沿用上面兩個;Log 明細查詢威脅列「AI 說明威脅」
  paSearchAi: 'netops.pa-search.ai',
  // AC6:安全事件頁「AI 摘要安全事件」(四類一起)
  paEventsAi: 'netops.pa-events.ai',
  // WR-3:戰情室 AI 每小時分析「立即分析」(includes netops.ai.use;節點由後端 WR-3 登記 deploy/gateway-rbac.yaml)
  paLiveAi: 'netops.pa-live.ai',
  // PR-2:安全規則手動重新整理(只給網管)
  paPolicyRefresh: 'netops.pa-policy-page.refresh',
  // PR-5:排序檢查「AI 判讀」(includes netops.ai.use)
  paPolicyAi: 'netops.pa-policy-page.ai',
  // TS-2:威脅特徵碼手動重新整理(只給網管)與 AI 摘要(admin + viewer)
  paSignatureRefresh: 'netops.pa-signature-page.refresh',
  paSignatureAi: 'netops.pa-signature-page.ai',
  // AV-3 / AV-4:AD 分析儀表板 AI 功能(儀表板摘要、帳號解析、時段明細解讀、AD 每日摘要;includes netops.ai.use)
  adInsightAi: 'netops.ad-insight.ai',
  // IR-2 / IR-4:標記 / 新增 / 處理 / 結案(只給 netops-admin)
  incidentWrite: 'netops.incident-page.write',
  // RP-3:編輯摘要 / AI 擬稿 / 發布 / 重新產生 / 回補(只給 netops-admin)
  reportManage: 'netops.report-page.manage',
  // SI-4 / KB-1b:標記電腦、標記 KB 狀態與更新目錄(只給 netops-admin)
  winUpdateMark: 'netops.winupdate-page.mark',
  winUpdateKbMark: 'netops.winupdate-kb.mark',
  // VP-4:VPN 個人連線紀錄與時間軸、Excel 匯出、AI 判斷撞密碼(AI 畫面留給 VP-6)
  vpnPersonal: 'netops.vpn-page.personal',
  vpnExport: 'netops.vpn-page.export',
  vpnAi: 'netops.vpn-page.ai',
  // AO-3:AD 目錄立即同步 / 刪除基準確認、修正 VPN 群組設定(只給 netops-admin)
  adObjectResync: 'netops.ad-object.resync',
  adVpnGroupWrite: 'netops.ad-vpn-group.write',
  // NS-8 / NS-9:群暉 NAS 按鈕節點(只給 netops-admin;gateway-rbac.yaml)
  nasOverviewAi: 'netops.nas-overview.ai',
  nasEventsExport: 'netops.nas-events.export',
  nasFindingsIncident: 'netops.nas-findings.incident',
  nasSettingsEdit: 'netops.nas-settings.edit',
} as const;

export const API = {
  ping: 'netops.ping.read',
  paRealtime: 'netops.pa-realtime.read',
  paRealtimeWrite: 'netops.pa-realtime.write',
  paRead: 'netops.pa.read',
  paLogRead: 'netops.pa-log.read',
  paQueryRead: 'netops.pa-query.read',
  ftpRead: 'netops.ftp.read',
  ftpWrite: 'netops.ftp.write',
  adRead: 'netops.ad.read',
  adLogRead: 'netops.ad-log.read',
  kbRead: 'netops.kb.read',
  kbWrite: 'netops.kb.write',
  ipNameRead: 'netops.ip-name.read',
  ipNameWrite: 'netops.ip-name.write',
  segmentRead: 'netops.segment.read',
  segmentWrite: 'netops.segment.write',
  aiUse: 'netops.ai.use',
  paPolicyRead: 'netops.pa-policy.read',
  paPolicyRefresh: 'netops.pa-policy.refresh',
  paSignatureRead: 'netops.pa-signature.read',
  paSignatureRefresh: 'netops.pa-signature.refresh',
  incidentRead: 'netops.incident.read',
  incidentWrite: 'netops.incident.write',
  reportRead: 'netops.report.read',
  reportWrite: 'netops.report.write',
  endpointRead: 'netops.endpoint.read',
  endpointMarkWrite: 'netops.endpoint-mark.write',
  kbCatalogRead: 'netops.kb-catalog.read',
  kbCatalogWrite: 'netops.kb-catalog.write',
  endpointAuditRead: 'netops.endpoint-audit.read',
  vpnRead: 'netops.vpn.read',
  vpnSessionRead: 'netops.vpn-session.read',
  adObjectRead: 'netops.ad-object.read',
  adObjectWrite: 'netops.ad-object.write',
  nasRead: 'netops.nas.read',
  nasLogRead: 'netops.nas-log.read',
  nasSettingsWrite: 'netops.nas-settings.write',
} as const;
