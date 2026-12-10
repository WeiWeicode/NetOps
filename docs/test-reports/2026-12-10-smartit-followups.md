# 測試報告:SmartIT §11 後續修正(O2 / O3 / O5 / O6、匯出 422 統一、授權 429 `retryAfter`)

## 1. 環境

- **分支**:`fix/smartit-followups`(從最新 `origin/develop` `fe29c7a` 建立)
- **部署區**:本機開發環境(Windows,Node.js >= 22)
- **執行指令**:
  - `backend/`:`npm run typecheck`、`npm run build`、`npm test`
  - `frontend/`:`npm run typecheck`、`npm run build`、`npm test`
  - 注:`backend/package.json` 無 `lint` script,以 `typecheck` + `build` + `test` 完整驗證。

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 | 耗時 |
| --- | ---: | ---: | ---: | --- |
| `backend` `npm run typecheck` | 1 | 0 | 0 | ~5s |
| `backend` `npm run build` | 1 | 0 | 0 | ~5s |
| `backend` `npm test` | 911 | 0 | 0 | 127.2s |
| `frontend` `npm run typecheck` | 1 | 0 | 0 | ~10s |
| `frontend` `npm run build` | 1 | 0 | 0 | 17.8s |
| `frontend` `npm test` | 503 (62 檔) | 0 | 0 | 31.5s |

### 新增 / 更新測試涵蓋

- 後端 `backend/test/unit/endpoint-audit.test.ts`:
  - `resolveAuditRange` 91 天拒絕回 `400 NETOPS_AUDIT_RANGE_TOO_LONG`,錯誤訊息含「含起訖共 90 天」與實際天數 `91`。
  - USB 與軟體異動匯出超過 10,000 筆皆回 `422 NETOPS_EXPORT_TOO_LARGE`(與 AD 匯出統一,依 Gateway `BACKEND-GUIDE.md` §5.3 業務規則不允許)。
  - 軟體授權 `refresh=true` 冷卻內回 `429 NETOPS_ENDPOINT_TOO_SOON`,並斷言 `details.retryAfter === 50`。
- 前端 `frontend/test/audit.mount.test.ts`:
  - O2:期間提示顯示「含起訖共 90 天」,輸入 91 天查詢顯示含起訖共 90 天與「91 天」。
  - O5:`mergeSoftwareComputers` 合併同一台電腦多個版本並自然排序(`1.2.0` → `1.10.0`、`16.2、16.10`),取最新安裝日,抽屜顯示去重台數「共 2 台」。
  - O6:軟體異動指標卡副標與表格不再出現 `SOFTWARE_CHANGE_TYPE_ADD` / `SOFTWARE_CHANGE_TYPE_REMOVE`,未知代碼(`SOFTWARE_CHANGE_TYPE_PATCH`)原樣顯示。
  - 429 `details.retryAfter`:授權重整遇 429 時依 `details.retryAfter` 顯示「42 秒後再試」。
- 前端 `frontend/test/endpoints.mount.test.ts`:
  - O3:微軟已知問題卡片與套用已知問題篩選後皆顯示依 KB 比對而非「影響版本」的說明。
  - 429 `details.retryAfter`:端點頁重新整理遇 429 時依 `details.retryAfter` 顯示「請於 37 秒後再試」。

## 3. 失敗項目

無。

## 4. 可能問題與觀察到的潛在風險

1. **`frontend` `npm run build` 單一 chunk 超過 500 kB 警告**:Vite 建置時提示部分既有 chunk 超過 500 kB(與 ECharts / UI 相關,本次未引入新套件),暫不影響功能。
2. **`audit.mount.test.ts` 出現 `Failed to resolve component: RouterLink` 警告**:因 `GTabs` 測試環境未掛 Vue Router,既有的測試警告,不影響斷言結果。
3. **跨環境既有整合測試**:本次為單元測試與前端元件掛載測試,未連線測試區真實 SmartIT SQL Server;合併到 `develop` 後建議於測試區確認端點稽核抽屜多版本軟體實際顯示效果。

## 5. 建議的處理項目

- 合併本 MR 後於測試區驗證:① 選取 91 天區間時稽核頁提示;② 已知問題篩選後確認說明列顯示;③ 抽屜多版本軟體合併顯示;④ 軟體異動頁不再露出英文代碼常數。
- `NETOPS_EXPORT_TOO_LARGE` 狀態碼統一為 **422**(依據 `../giga-api-gateway-bff/docs/BACKEND-GUIDE.md` §5.3 與 `FRONTEND-GUIDE.md` §6.4「業務規則不允許」),不影響既有 AD 匯出路由契約。
