# 審查紀錄：SI-4 SmartIT 端點資訊權限登記（MR !244）

> 審查者：Gemini（GitLab MR !244 留言 `#1642`，2026-12-08T08:55:58+08:00）
> 對象：`feature/smartit-winupdate`（`c5ce186`）— 敏感變更（RBAC：`deploy/gateway-rbac.yaml`）
> 本次只審查與留存紀錄，未修改對方分支。

## 審查結論

**結論：通過，可以合併。**

| 檢查項目 | 結果 |
| --- | --- |
| 節點與企劃 §7 一致 | ✅ `netops.group.smartit`（sort 22、`icon: monitor`，位於 `netops.group.ad` sort 20 與 `netops.group.ops` sort 25 之間）、`netops.winupdate-page.read`（sort 10）、`netops.winupdate-page.mark`（button，parent `netops.winupdate-page.read`）、`netops.endpoint-page.read`（sort 20）；`monitor` 圖示在 NetOps 與 GigaItApp `ui/icons.ts` 皆有登記 |
| `includes` 與前後端 / OpenAPI 一致 | ✅ 兩個選單節點只綁 `.read`（`netops.endpoint.read`，符合 `BACKEND-GUIDE §6.1`）；按鈕綁 `netops.endpoint-mark.write` + `netops.endpoint.read`。與 `backend/src/openapi.ts`（2 個 `x-permissions`）、`backend/src/modules/endpoints/routes.ts`（`netops.endpoint.read` ×6、`netops.endpoint-mark.write` ×2）、前端 `perms.ts`、`router.ts`、`useEndpoints.ts`、`mock/gateway.ts` 全部對齊 |
| 最小權限與個資隔離 | ✅ SmartIT 含使用者帳號、姓名、部門個資，3 個新節點全數只指派給 `netops-admin`；`netops-viewer` 未列且無其他節點間接 `includes` 這兩個 API 權限，選單層與 BFF 層皆隔離 |
| 角色與範圍檢查 | ✅ 未新增角色、未設定 `adGroups` / `companies`（D15）；YAML 解析通過（51 節點無重複、無懸空 `parent`），符合 `deploy/apply-gateway-rbac.sh` 範圍檢查（頂層僅 `permissions` / `roles`，全部代碼與 `includes` 皆屬 `netops.*` / `netops-*`） |

## 提醒（不阻擋合併）

1. **部署與套用順序**：檔頭寫明 API 權限由 `netops-api` 啟動時自動註冊；合併上測試區後，若 `rbac-test` 早於新映像啟動執行，`includes` 會略過，需重跑一次 `rbac-test`。新路由為 Gateway **草稿**，需在 GigaItApp 發布後 API 才會通；SI-5 驗收請以 `admin` / `viewer` 兩帳號實測（確認 `viewer` 呼叫 `/api/netops/endpoints` 回 403）。
2. **共用按鈕註記（低）**：`Endpoints.vue` 與 `WinUpdate.vue` 共用 `netops.winupdate-page.mark`（parent 掛在 `netops.winupdate-page.read` 下），日後可在 `deploy/gateway-rbac.yaml` 補一行註解說明（同 `netops.incident-page.write`），方便未來自訂角色辨識。
3. **企劃 Q6 延伸（低）**：`POST /v1/endpoint-refreshes` 與 `GET /v1/endpoints/export` 均使用 `netops.endpoint.read`；目前只給 `netops-admin` 無問題，若日後依 Q6 開設唯讀主管角色並指派這兩個選單節點，也會同時取得手動重讀快取（60 秒冷卻）與匯出含個資 CSV 的權限，屆時可視需要拆分。
