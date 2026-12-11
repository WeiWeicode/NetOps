# 測試報告:AO-3「AD 網域 › 網域物件」頁與 AO-4「VPN 使用紀錄與 AD 群組連動」V1–V5

## 1. 環境

- **分支 / Commit**:`feature/ao-3-4-objects-vpn`(自最新 `origin/develop` `d6c6147` 建立,落後 `0` 個 commit)
- **部署區**:本機開發機(`dev`,不含 DB migration,未連線測試 / 正式 SQL Server、ClickHouse 與 Redis)
- **執行指令**:
  - 後端(`NetOps/backend/`):
    - `npm run typecheck`
    - `npm run db:check-2012`
    - `npm run build`
    - `npm test`
    - `npm run openapi`
  - 前端(`NetOps/frontend/`):
    - `npm run typecheck`
    - `npm run build`
    - `npm test`

## 2. 結果

| 範圍 | 指令 | 通過 | 失敗 | 略過 | 說明 |
| --- | --- | --- | --- | --- | --- |
| 後端 | `npm run typecheck` | 1 | 0 | 0 | TypeScript 嚴格模式無錯誤 |
| 後端 | `npm run db:check-2012` | 3 檔 | 0 | 0 | SQL Server 2012 靜態語法與 schema 邊界通過(本 MR 無新 migration) |
| 後端 | `npm run build` | 1 | 0 | 0 | `tsconfig.build.json` 建置通過 |
| 後端 | `npm test` | 967 | 0 | 0 | 249 suites 全數通過,含新增 `ao3-ad-objects.test.ts`、`ao4-vpn-ad-linkage.test.ts`、`ad-directory-writer.test.ts` 及 `app.test.ts` OpenAPI 檢查 |
| 後端 | `npm run openapi` | 1 | 0 | 0 | 正常退出(已修 N8 `adDirectory: { worker: false }`),輸出合法 JSON 並包含 12 支新增 AO-3 / AO-4 路徑 |
| 前端 | `npm run typecheck` | 1 | 0 | 0 | `vue-tsc --noEmit` 通過 |
| 前端 | `npm run build` | 1 | 0 | 0 | Vite 正式建置通過 |
| 前端 | `npm test` | 514 | 0 | 0 | 64 檔全數通過,含新增 `adObjects.mount.test.ts`(3 項)、`vpnAdLinkage.mount.test.ts`(4 項)、既有 `vpn.mount.test.ts` 與 `slots.test.ts` |

## 3. 失敗項目

無失敗項目。

*(註:首次將前後端測試同時並行跑在同一台開發機時,曾因 CPU 競爭造成 2 個既有前端超時與 2 個新抽屜測試未查詢 `GDrawer` Teleport 的 `document.body`;修正新測試使用 `attachTo: document.body` 並單獨執行完整前端套件後,64 檔 / 514 測試全數通過,無任何跳過或放寬。)*

## 4. 可能問題與潛在風險

1. **敏感變更 `deploy/gateway-rbac.yaml` 需 Claude 重點審查**:
   - 新增 `netops.ad-object-page.read`(選單,掛在 `netops.group.ad`,sort `15`,涵蓋 `netops.ad-object.read`)、`netops.ad-object.resync`、`netops.ad-vpn-group.write`(皆涵蓋 `netops.ad-object.write`),三個節點皆只給 `netops-admin`。
   - `netops.vpn-page.personal`(僅 `netops-admin` 持有)的 `includes` 新增 `netops.ad-object.read`;`netops.vpn-page.read`(`netops-viewer` 持有)維持完全不動,確保檢視者零 AD 物件權限。
2. **本機未連線真實 SQL Server 2012 執行整合測試**:
   - `ad-directory.ts` 新增的反向遞迴 CTE `listMemberOfGroups` 與 `vpn-sessions.ts` 的 `readAccountLastLogin` / `readEarliestDay` 均已符合 SQL Server 2012 語法且全數參數化,並經單元測試與假資料驗證;真實 SQL Server 執行計畫與索引效能將於測試區合併後透過實際快照確認。
3. **`vpn_session` `accounts` IN 條件上限與大群組考量**:
   - 為支援單一 VPN 群組(實況 `VPNuse` 約 86 人)篩選,`infra/db/vpn-sessions.ts` 將 `accounts` IN 上限由 20 調整為 500(遠低於 SQL Server 2,100 參數上限),並正確處理 0 成員空陣列(`1 = 0`)。若未來單一 VPN 群組超過 500 名成員,需改以暫存表或分批查詢。
4. **`ad_object` 記憶體內篩選與 OU 樹建構假設**:
   - `listObjects`、`ouTree`、`healthChecks` 目前一次讀出單一網域有效物件於記憶體建構階層與過濾,符合目前單一網域約 1,600–5,000 物件規模;若未來跨多網域累計超過數萬筆物件,可將分頁與關鍵字篩選下推 SQL。
5. **資料準確度與過渡期提醒**:
   - `lastLogonAt` 來源為 `lastLogonTimestamp`(AD 複寫延遲 9–14 天),前端抽屜與健康檢查已明文標示「近似值」。
   - VPN 連線紀錄歷史若尚未滿 90 天(如剛上線初期),V2「VPN 群組」與 V3「權限盤點」② 會透過 `historyInfo` 顯示提示橫幅,避免將歷史不足誤判為長期未使用。
   - 測試區若採「正式區轉送模式」,「立即同步」按鈕對測試區無效(既有架構限制,`HANDOFF.md` 2026-12-10)。

## 5. 建議的處理項目

1. 請 **Claude** 審查 `feature/ao-3-4-objects-vpn`(重點檢視敏感變更 `deploy/gateway-rbac.yaml`、Q17 密碼疑慮遮罩與關鍵字防側通道、`ad-directory.ts` SQL Server 2012 CTE、VPN 權限盤點五項邏輯與前後端測試)。
2. 審查通過並合併至 `develop` 後,確認 GitLab CI `check:backend`、`check:frontend`、`deploy-api-test`、`deploy-web-test`、`rbac-test` 全數通過。
3. 於 GigaItApp 測試區發佈 12 支新增 API 路由草稿(`POST /api/netops/ad/directory-warnings/ack`、`/ad/ou-tree`、`/ad/objects*`、`/ad/health-checks`、`/ad/vpn-groups*`、`/vpn/groups*`、`/vpn/permission-review`)。
4. 確認 `GSMC-DC1` 首次完整目錄快照寫入後,於測試區進行 AO-3 與 AO-4(V1–V5)畫面驗收,並以一般帳號(`netops-viewer`)複驗看不到「網域物件」選單、看不到 VPN「VPN 群組 / 權限盤點」分頁且直打 API 回 403。
5. 後續依企劃推進 AO-6(V6–V7 PA 流量交叉)與 AO-7(SmartIT S1–S3,含 V3-⑥)。
