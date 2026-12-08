# 給 Gemini:SmartIT 端點資訊 SI-5 待修手冊

> 來源:`docs/test-reports/2026-12-08-smartit-si5-acceptance.md`。分工:**Gemini 實作,Claude 審查**(需求方 2026-12-08 指定)。審查意見寫 MR 評論或 `docs/reviews/2026-12-08-smartit-si5-fix.md`;你不直接改 Claude 的分支,Claude 也不改你的。

## 規則(先讀)

- 先讀 `AGENT.md`、`docs/SMARTIT-PLAN.md` §4–§7。開發前 `git fetch origin`,從 `origin/develop` 開分支;`develop` / `main` 不推、不 force push,只推工作分支並開 MR。
- 提交訊息 `<type>(<scope>): <中文說明>`,一次提交一件事。
- 不得為了讓測試通過而刪除、放寬、跳過測試。
- 動到 `deploy/gateway-rbac.yaml`、Dockerfile、CI、migration 屬敏感變更,MR 描述要寫明並等 Claude 審查紀錄。
- 密碼、金鑰不進程式碼、文件或對話。
- 權限代碼、路由、錯誤代碼不自創(以 Gateway docs 為準)。
- 修完要在 MR 描述寫測試方式與結果,並寫 `docs/test-reports/2026-12-DD-smartit-si5-fix.md`。

## 一、小修(MR-1:`fix/smartit-si5-polish`,可一個 MR)

| 編號 | 要做什麼 | 位置 | 驗收 |
| --- | --- | --- | --- |
| F1 | 8 張指標卡等高:卡片 `align-items: stretch` 並給統一 `min-height`,或縮短說明文字使每張最多同樣行數;寬螢幕單排與窄視窗兩列都要整齊 | `frontend/src/pages/smartit/WinUpdate.vue`(grid 約 L276–L288 與卡片樣式) | 寬 / 窄視窗截圖,8 張卡高度相同、頂端對齊 |
| F2 | 失敗排行加一行說明:「含 .NET / Office / Defender 等非 OS 更新;指標卡只算 OS 更新」;Defender 定義檔依版本合併為一列(以更新名稱去掉版本號分組),或在標題標示「(多版本)」。**先確認後端分組邏輯再決定做法,不要改指標卡口徑** | `WinUpdate.vue`、`backend/src/modules/endpoints/winupdate.ts` | 排行表有說明;Defender 不再佔多列(若選合併) |
| F3 | 點 OS 版本分布的列時:套用到**該版本**(新增 `version` 篩選,後端 `/endpoints` 支援),或維持系列篩選但在篩選標籤明確顯示「Windows 11 全系列(81 台)」。建議前者 | `WinUpdate.vue`、`routes.ts`、`service.ts` | 點「Windows 11 Pro 25H2」清單為 66 台;清單篩選標籤清楚 |
| F4 | 「有效到」日期欄加 `min`(今天,本地時區);伺服器端驗證保持不變 | `frontend/src/components/endpoints/EndpointMarkModal.vue` | 無法選今天以前的日期;直接送過去日期仍回 400 |
| F5 | 「取消標記」加確認;異動紀錄的「取消」列保留被取消的標記種類與備註(例如標記欄存「取消前:追蹤處理中」) | `EndpointMarkModal.vue`、`backend/src/infra/store/endpoints.ts`、`service.ts` | 取消後紀錄看得出取消了什麼;單元測試涵蓋 |
| F6 | CSV「標記時間」改成 `+08:00` 格式,與 Agent / 盤點時間一致 | `backend/src/modules/endpoints/service.ts`(匯出)、對應測試 | CSV 該欄為 `2026-12-08T09:14:37+08:00` |

F7(SmartIT TLS 不驗憑證)不在本次範圍,等公司 CA。

## 二、標記綁定事件處理(MR-2:`feature/smartit-endpoint-incident`)

**需求(需求方 2026-12-08):** 標記電腦的功能應該和「事件處理」綁定。

**開工前:先取得需求方決定,不要自行選。** 兩個方案(詳見驗收報告 §5-1):

- A. 端點標記改成建 INC 單 / 加到既有 INC 單(事件來源新增 `endpoint`)。
- B. 保留現有標記,另加「建立事件單」並互相連結。

**參考既有實作(IR 已上線):**

- 前端:`frontend/src/components/incident/MarkButton.vue`、`MarkDialog.vue`(`source: 'pa' | 'ad'`、`lookupKey`、`incidentApi.openByKey / addEvidence / create`)。
- 後端:`backend/src/modules/incident/{routes,service,sources}.ts`。
- 企劃:`docs/INCIDENT-REPORT-PLAN.md` §3.2、§5。
- 端點標記現況:`EndpointMarkModal.vue`、`backend/src/infra/store/endpoints.ts`(`marks.json`、`mark-history.json`)。

**需要設計的點(實作前先寫成短設計並交 Claude 審):**

1. 事件來源 `endpoint` 的證據資料格式(電腦名稱、IP、使用者、OS / 組建、支援期限、最後 OS 更新、狀態),不放個資以外的敏感內容。
2. `lookupKey` 用 SmartIT `serial`(同一台電腦只列同來源未結案單)。
3. 「需處理未標記」定義是否改為「沒有開啟中事件單」;過期有效日期如何處理。
4. 原有標記資料(測試區現有 1 筆)與標記紀錄是否遷移、舊 API(`PUT/DELETE /endpoint-marks`)是否保留。
5. 權限:沿用 `netops.incident-page.write` / `netops.incident.write`;端點頁按鈕掛點的 RBAC 變更會動 `deploy/gateway-rbac.yaml`(敏感變更,要 Claude 審查紀錄)。
6. 兩個頁面(Windows 更新合規、端點電腦)與明細抽屜「標記紀錄」分頁要改為顯示關聯的事件單(編號、狀態、連結 `/ops/incidents`)。
7. 單元測試、前端掛載測試;更新 `docs/API.md`、`docs/SMARTIT-PLAN.md` §6–§8、架構資料(若有變動:`GigaNexusAIPlan/architecture/*.json` 與 `npm run arch:check`)。

## 三、驗收(修完後,由 Claude 在測試區重驗)

- F1:卡片等高(寬 / 窄)。
- F3:OS 列點選台數一致。
- F4 / F5 / F6:過期日、取消紀錄、CSV 時間。
- MR-2:新增、加到既有單、取消 / 結案後的「需處理未標記」連動;viewer 無寫入權限。
- 補驗 6b:viewer 呼叫 `/api/netops/endpoints` 回 403(需求方)。
