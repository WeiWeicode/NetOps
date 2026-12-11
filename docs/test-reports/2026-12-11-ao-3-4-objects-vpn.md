# 測試報告:AO-3「AD 網域 › 網域物件」頁與 AO-4「VPN 使用紀錄與 AD 群組連動」V1–V5(含 Claude 2026-12-11 審查修正)

## 1. 環境

- **分支 / Commit**:`feature/ao-3-4-objects-vpn`(自最新 `origin/develop` `d6c6147` 建立,落後 `0` 個 commit;含 Claude 2026-12-11 審查修正 M1–M5、S1–S5、S7)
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
| 後端 | `npm test` | 972 | 0 | 0 | 249 suites 全數通過,含審查修正測試:M1 密碼遮罩變形/全形/非誤判、M2 綁定 `runId` 與重複確認 409、M3 跨網域同名帳號隔離、M4 650 人分批查詢不截斷、M5 `base`/`access` 分類、S1 89/91 天邊界、S2 排除 `unknown`、S3 60 秒與 `finished_at` 快取失效、S5 `query`/`stats` 子鍵白名單、S7 精確離職 OU、巢狀群組有效成員、`expired` 與 `missing-base-group` |
| 後端 | `npm run openapi` | 1 | 0 | 0 | 正常退出(N8),`/v1/ad/directory-runs/{runId}/deletion-confirmations` 標記 `x-permission: netops.ad-object.write` 與 `x-audit-level: body` |
| 前端 | `npm run typecheck` | 1 | 0 | 0 | `vue-tsc --noEmit` 通過 |
| 前端 | `npm run build` | 1 | 0 | 0 | Vite 正式建置通過 |
| 前端 | `npm test` | 516 | 0 | 0 | 64 檔全數通過,含 `adObjects.mount.test.ts`(4 項,含 M2 `runId` 傳遞與 S4 seq 防護)、`vpnAdLinkage.mount.test.ts`(5 項,含 S4 seq 防護)、既有 `vpn.mount.test.ts` 與 `slots.test.ts` |

## 3. 失敗項目

無失敗項目。

*(補充:新增 `expired` 到期帳號健康檢查測試時,發現 `health.ts` 的 `disabledInGroups` 原僅檢查 `flags.disabled` 未納入 `expired || resigned`,已於本次一併修正並通過全套測試。)*

## 4. 可能問題與潛在風險

1. **敏感變更 `deploy/gateway-rbac.yaml` 需 Claude 複審**:
   - 新增 `netops.ad-object-page.read`(選單,掛在 `netops.group.ad`,sort `15`,涵蓋 `netops.ad-object.read`)、`netops.ad-object.resync`、`netops.ad-vpn-group.write`(皆涵蓋 `netops.ad-object.write`),三個節點皆只給 `netops-admin`。
   - `netops.vpn-page.personal`(僅 `netops-admin` 持有)的 `includes` 新增 `netops.ad-object.read`;`netops.vpn-page.read`(`netops-viewer` 持有)維持完全不動,確保檢視者零 AD 物件權限。
2. **S6 技術限制(與審查建議不同之處,待需求方確認)**:
   - Gateway `X-Internal-Token`(`GatewayIdentity`)只帶 `roles`,不含個別權限清單,且每條路由只支援單一 `x-permission`(`giga-api-gateway-bff/docs/BACKEND-GUIDE.md` §2.1 / §4.3 / §6.1),因此後端無法於 `/v1/vpn/sessions`、`/v1/vpn/timeline` 單一路由內額外檢查 `netops.ad-object.read`。
   - 目前安全邊界依賴 `deploy/gateway-rbac.yaml`:`netops.vpn-session.read` 與 `netops.ad-object.read` 均僅授與 `netops-admin`(`netops-viewer` 兩者皆無)。若未來規劃將 `netops.vpn-session.read` 開放給無 `netops.ad-object.read` 的角色,需再討論是否拆路由或設組合權限代碼。
3. **本機未連線真實 SQL Server 2012 執行整合測試**:
   - `ad-directory.ts` 新增之 `confirmDeletionWarning`(單一交易 `UPDLOCK, HOLDLOCK`)、反向遞迴 CTE `listMemberOfGroups` 與 `vpn-sessions.ts` 之分批查詢與 `readAccountLastLoginRows` 均已符合 SQL Server 2012 語法且全數參數化,並經 `ad-directory-db.test.ts` SQL 2012 靜態檢查與 mock pool 測試驗證;實際執行計畫將於測試區合併後驗證。
4. **資料準確度與過渡期提醒**:
   - `lastLogonAt` 來源為 `lastLogonTimestamp`(AD 複寫延遲 9–14 天),前端已標示「近似值」。
   - VPN 連線紀錄歷史若尚未滿 90 天,V2 與 V3 ② 會透過 `historyInfo` 顯示提示橫幅。
   - **需求方 2026-12-11 決定**:事件單 `ad-object` 證據維持現狀(可存姓名、部門、OU、群組,`netops-viewer` 可於事件單看見,比照 SmartIT `endpoint` 來源先例)。

## 5. 建議的處理項目

1. 請 **Claude** 複審本 MR(含敏感變更 `deploy/gateway-rbac.yaml` 與 M1–M5 / S1–S7 修正對照),確認 MR pipeline(`check:backend`、`check:frontend`)綠燈。
2. 請需求方確認 **S6** 是否接受現況(維持 `netops.vpn-session.read` 僅授 `netops-admin`,不另拆路由)。
3. 合併至 `develop` 後確認測試區 `deploy-api-test`、`deploy-web-test`、`rbac-test` 通過,並於 GigaItApp 測試區發佈 12 支新增 API 路由草稿(含 `POST /api/netops/ad/directory-runs/{runId}/deletion-confirmations`)。
4. 確認 `GSMC-DC1` 首次完整目錄快照寫入後進行測試區畫面驗收與一般帳號(`netops-viewer`)403 複驗。
5. 後續推進 AO-6(V6–V7 PA 流量交叉)與 AO-7(SmartIT S1–S3,含 V3-⑥)。
