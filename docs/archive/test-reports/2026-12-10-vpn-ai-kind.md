# 測試報告：VP-6 VPN 登入失敗 AI 撞密碼研判（`kind: "vpn"`）

- 日期：2026-12-10
- 分支：`feature/vpn-ai-kind`
- 依據：`docs/GEMINI-PROMPT-VP6-SI-FIX.md`（第四批）、`docs/VPN-REPORT-PLAN.md` §5.4 / §7、`docs/API.md` §10.3

## 1. 變更摘要

### 後端
1. 新增純函式模組 `backend/src/modules/ai/core/vpn-explain.ts`：
   - `vpnContext(data, max)` 只輸出期間、地區篩選、資料完整度、整體失敗 KPI（總失敗數、非公司帳號/公司工號失敗數、來源 IP 數、主要地區分布）、前 15 名來源 IP（IP、地區、失敗次數、嘗試不同帳號數、是否曾成功 / 高風險）與每日登入成功 vs 失敗趨勢。
   - 外部 PA 字串一律清理控制字元、換行、零寬字元與 Markdown 分隔符號，並維持 8,000 字上限與 `clipped` 標記。
   - `VPN_EXPLAIN_PROMPT` 與 `VPN_EXPLAIN_TASK` 要求繁體中文 Markdown 輸出、優先標示「高風險曾成功登入」IP、給予具體處理建議（封鎖 IP 前確認、核對成功登入帳號與重設密碼、事件單追蹤），且禁止編造資料與輸出 PA 指令。
2. `backend/src/modules/vpn/query-service.ts` 新增 `failuresForAi({ from, to, region? })`：
   - 只呼叫 ClickHouse 統計查詢（`failureSummary`、`failureDailyStats`、`failureTopIps`、`earliest`），**完全不呼叫 `failureEventsPage`**，從資料來源層即阻絕帳號原文、主機名稱與原始 log 進入 AI 路徑。
3. `backend/src/modules/ai/service.ts`、`routes.ts` 與 `backend/src/app.ts`：
   - `POST /v1/ai/explanations` 新增 `kind: 'vpn'`（`params: { from, to, region? }`）。
   - `explain` 處理 `kind: 'vpn'` 時**不附 `deps.ipNames`（避免帶入員工姓名與部門）也不附知識庫筆記**。
   - 補齊 OpenAPI schema、`x-gherkin` 場景（並維持 `description` ≤ 1000 字）與 `docs/API.md` §10.3 文件。
   - 權限沿用既有 `netops.vpn-page.ai`（`includes: [netops.ai.use, netops.vpn.read]`），**未修改 `deploy/gateway-rbac.yaml`**。

### 前端
1. `frontend/src/api/ai.ts` 與 `frontend/src/composables/useAiExplain.ts`：擴充 `ExplainInput`、`ExplainMeta` 與 `explainNotices` 支援 `kind: 'vpn'`。
2. `frontend/src/composables/useVpn.ts`、`frontend/src/pages/firewall/Vpn.vue`、`frontend/src/components/vpn/VpnFailuresTab.vue`：
   - 新增 `canAi = computed(() => can(UI.vpnAi) && can(API.aiUse))`。
   - 於「登入失敗」分頁嵌入共用 `AiExplainPanel`（「AI 判斷撞密碼」），僅送目前期間與地區篩選；無 `netops.vpn-page.ai` 權限（檢視者）完全隱藏。

## 2. 驗證命令與結果

| 項目 | 指令 | 結果 |
| --- | --- | --- |
| 後端型別檢查 | `cd backend && npm run typecheck` | 通過（0 error） |
| 後端建置 | `cd backend && npm run build` | 通過 |
| 後端單元 / API 測試 | `cd backend && npm test` | **920 通過 / 0 失敗 / 0 略過**（含新增 `vpn-ai.test.ts` 9 項） |
| 前端型別檢查 | `cd frontend && npm run typecheck` | 通過（0 error） |
| 前端建置 | `cd frontend && npm run build` | 通過 |
| 前端單元 / 元件測試 | `cd frontend && npm test` | **62 檔 / 503 通過 / 0 失敗**（含新增 VP-6 元件測試 2 項） |

## 3. 隱私與資安驗證重點（`backend/test/unit/vpn-ai.test.ts`）

- 刻意於假 `GpQueryReader.failureEventsPage` 放入敏感帳號（`S000001`、`corp\S112009`、`admin-secret`）、主機（`NB-SECRET-01`）與原始錯誤字串（`RAW_ERROR_SECRET_LOG`、`RAW_DESC_SECRET`），並於 `app.ipNames` 寫入同 IP（`198.51.100.7`）之員工姓名（`王小明`）、部門（`資訊處` / `IT01`）與備註（`機密備註`）。
- 實測確認：
  1. `reader.failureEventsPageCalls === 0`（完全未讀取原始失敗事件列）。
  2. 送給假 LLM（`/v1/chat/completions`）的完整 `messages` 包含期間、來源 IP、地區、失敗次數、嘗試帳號數與「曾有成功登入（高風險）」統計，且**完全不包含**上述任何帳號原文、員工姓名、部門、主機名稱、IP 對照表備註或原始 log 字串。
  3. 參數驗證（400 / 422）、無 ClickHouse 來源（503 `NETOPS_CLICKHOUSE_UNAVAILABLE`）、未設定 LLM（409 `NETOPS_AI_DISABLED`）及 OpenAPI `x-gherkin` 皆通過。
