# 測試報告:AV-4 AD 分析儀表板(儀表板 + 熱力圖)(2026-12-02)

## 1. 環境

- 分支:`feature/av-4-ad-dashboard`(從 `origin/develop` `d6fa08e` 建立獨立 worktree `../NetOps-av4-ad`)
- 部署區:本機(dev);未部署測試區、未碰正式區
- 執行者:Gemini
- 執行指令:
  - `frontend/`:`npm run typecheck`、`npm test`、`npm run build`、`npx vitest run test/adViz.mount.test.ts`
  - `backend/`:`npm test`、`npx tsx --test test/unit/app.test.ts`
  - RBAC 結構檢查:檢核 `deploy/gateway-rbac.yaml` 含 `netops.ad-insight.read` 節點、僅加入 `netops-admin`、`netops-viewer` 未加入

## 2. 結果

| 範圍 / 指令 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | --- | --- | --- |
| `frontend/`:`npm run typecheck` | 通過 | 0 | 0 | `vue-tsc --noEmit -p tsconfig.json` 0 錯誤 |
| `frontend/`:`npm test` | 391(48 檔) | 0 | 0 | 含本批新增 `test/adViz.mount.test.ts` 12 項掛載與邏輯測試 |
| `frontend/`:`npm run build` | 通過 | 0 | 0 | ECharts 維持動態分割(`dist/assets/echarts-*.js`,304.32 kB gzip),主入口 92.63 kB gzip(符合 D40) |
| `backend/`:`npx tsx --test test/unit/app.test.ts` | 12 | 0 | 0 | OpenAPI 與骨架檢查全數通過 |
| `backend/`:`npm test` | 676 | 4 | 0 | **4 項失敗皆為 `origin/develop`(`d6fa08e`)既有之 `ad-viz.test.ts` 14 天 TTL 預期值未同步**(見 §3) |
| `deploy/gateway-rbac.yaml` 結構檢查 | 通過 | 0 | 0 | `hasNode: true`、`inAdmin: true`、`inViewer: false` |

### 新增前端測試覆蓋(`frontend/test/adViz.mount.test.ts`,12 項)

1. 權限隱藏與路由守衛:缺少 `netops.ad-insight.read` 時側欄不顯示選單且 `decideGuard` 導向 `/403`;具備權限時顯示於「AD 網域」並放行。
2. C1–C11 儀表板:C1 六張指標卡(`prev` 比較與 `prev === null` 不顯示增減、第 6 張 DC Agent 卡及 424 Redis 降級)、`coverage.rawPartial` 與 `*Truncated` 提示、`includeMachine` 電腦帳號開關、本次無 AI 按鈕(AV-3 保留位置)。
3. C3 `relation` 標示與資安:全部 5 種值(`self` 本人電腦 / `other` 他人電腦醒目 / `unlinked` 對照表無工號 / `unregistered` 未登記 / `unknown` 非工號帳號)、C4 `repeated`(反覆鎖定)、姓名與部門純文字防 XSS(無 `v-html`)、下鑽 `/ad/search` 網址不含姓名與部門個資(超過 31 天自動裁切)。
4. `null` vs `0`:C2 趨勢圖 ECharts `option`(`connectNulls: false`、`null` 與 `0` 區分)與表格「無資料」、熱力圖 `is-null` 斜線底紋(點擊不送明細請求)與 `0` 格、`tip` 內容、星期 × 小時 168 格與 422 保留期限提示。
5. 202 輪詢與取消:時段明細抽屜收到 202 時經 `useJob` 輪詢至完成並顯示 `source`(`hot` / `cold` / `mixed`)徽章;關閉抽屜時呼叫 `DELETE /api/netops/ad/slices/{id}` 取消進行中工作。
6. 錯誤代碼提示(一律含 `requestId`):429 依 `Retry-After` 自動重試一次且第二次不再無限重試、409 冷歸檔未開顯示可查起點並保留格子彙總、404 冷歸檔缺日、503 資料庫暫時無法使用。

## 3. 失敗項目

前端全部通過(0 失敗)。後端 `npm test` 出現 **4 項既有失敗**,全部位於 `backend/test/unit/ad-viz.test.ts`(本次依任務禁止清單未修改 `backend/`):

1. `backend/test/unit/ad-viz.test.ts:235` — `C1–C11 與帳號連動(姓名、部門、本人 / 他人電腦)`
   - 錯誤摘錄:`AssertionError: actual '2026-11-18T00:00:00+08:00' !== expected '2026-11-29T00:00:00+08:00'`
2. `backend/test/unit/ad-viz.test.ts:254` — `期間早於原始事件保留期限:C3–C11 只查保留期限內,rawPartial 為 true;整段超過時不查原始表`
   - 錯誤摘錄:`AssertionError: assert.ok(b.notes.some((n) => n.includes('2026-11-29')))`
3. `backend/test/unit/ad-viz.test.ts:392` — `冷資料:冷歸檔關閉 409;開放時讀冷歸檔、跨分界合併;忙碌 429`
   - 錯誤摘錄:`AssertionError: 200 !== 409`(查詢 `2026-11-20` 落在新 14 天熱資料範圍 `2026-11-18` 內)
4. `backend/test/unit/ad-viz.test.ts:454` — `冷資料同一人同條件併發:重用同一個工作,不回 429`
   - 錯誤摘錄:`AssertionError: 0 !== 1`(同上,`2026-11-20` 走了熱查詢未觸發冷查詢計數)

## 4. 可能問題

| # | 項目 | 推測原因與影響 | 相關檔案與行號 | 重現步驟 |
| --- | --- | --- | --- | --- |
| P1 | `backend/test/unit/ad-viz.test.ts` 4 項失敗 | `origin/develop` 最新提交 `d6fa08e`(`Merge branch 'fix/ad-test-ttl-14d' into 'develop'`)將 dev/test 環境的 `ad.ttlDays` 由 3 天調為 14 天,使 `NOW = 2026-12-01` 時的 `rawFrom` / `hotFloor` 由 `2026-11-29` 變成 `2026-11-18`,但 `ad-viz.test.ts` 仍以 3 天 TTL 撰寫斷言。影響範圍:後端單元測試 CI。 | `backend/test/unit/ad-viz.test.ts#L235,L254,L392,L454` | 在 `backend/` 執行 `npm test` |
| P2 | 建置 chunk 大小警告 | Vite 提醒 `echarts-*.js` 超過 500 kB(911.72 kB / gzip 304.32 kB),因已於 `GEChart.vue` 動態 `import('./echarts')` 分割(D40),不影響首頁載入;本次只新增 `ScatterChart` 供 C7 使用。 | `frontend/src/ui/charts/echarts.ts#L9-L15` | 在 `frontend/` 執行 `npm run build` |
| P3 | 既有測試檔 `ECONNREFUSED 127.0.0.1:3000` 訊息 | `ipNames.mount.test.ts` / `warroom.mount.test.ts` 等既有測試在無本機伺服器時會印出連線拒絕錯誤訊息,但測試結果皆為通過(既有現象,非本批引入)。 | 既有前端測試 | 在 `frontend/` 執行 `npm test` |
| P4 | 實機視覺與四主題對比尚未在瀏覽器驗收 | 本次驗證於 happy-dom 掛載測試與 `vite build` 完成,四種主題風格(玻璃 / 扁平 × 明亮 / 黑暗)、窄螢幕 RWD 與實機 ClickHouse / 冷歸檔互動須於測試區合併後實測。 | `frontend/src/pages/ad/Insight.vue` 與其子元件 | 合併至 `develop` 部署測試區後開啟 `/netops/ad/insight` |

## 5. 建議的處理項目

1. 請 **Claude** 審查 `deploy/gateway-rbac.yaml` 權限變更(敏感變更),並同步修正 `backend/test/unit/ad-viz.test.ts` 對應 14 天 TTL(`d6fa08e`)的斷言日期與冷資料測試日期。
2. MR 合併至 `develop` 後,請需求方於 GigaItApp 確認並發佈路由,並確認 `netops-admin` 角色於「AD 網域」群組可見「AD 分析儀表板」(`netops-viewer` 不可見)。
3. AV-5 測試區驗收時,以瀏覽器驗證四種主題風格、`prefers-reduced-motion`、實際 ClickHouse 查詢、202 長查詢取消與 409 / 404 冷歸檔錯誤提示。
4. 後續 AV-3 完成 AD AI 解析 API 後,再於 `Insight.vue` 預留插槽(`data-slot="ai-actions-reserved"`)補上 AI 按鈕。
