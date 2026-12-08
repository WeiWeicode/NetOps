# 給 Gemini(1/3):SmartIT 端點資訊 SI-5 待修 + 標記綁定事件單

> 來源:`docs/archive/test-reports/2026-12-08-smartit-si5-acceptance.md`。本手冊是三份中的第 1 份,後兩份是 `GEMINI-PROMPT-SMARTIT-HEALTH.md`(第 2 份)與 `GEMINI-PROMPT-SMARTIT-KNOWN-ISSUES.md`(第 3 份),**依序做、依序開 MR**。
> 分工:**Gemini 實作,Claude 審查**(需求方 2026-12-08 指定)。審查意見寫 MR 評論或 `docs/reviews/2026-12-08-smartit-si5-fix.md`;你不直接改 Claude 的分支,Claude 也不改你的。

## 0. 共同規則(三份手冊都適用)

**開工前先讀**:`AGENT.md`(全文,尤其 §1–§5、§7.2、§8、§9)、`docs/SMARTIT-PLAN.md` §4–§10、本手冊指定的章節與檔案。找程式碼先用 CodeGraph(`codegraph explore "<問題>"`)。

**Git**

- `git remote -v` 確認 `origin` 指向 `10.10.130.123`(GitLab);先 `git fetch origin`,回報目前分支落後基準分支幾個 commit。
- 分支從指定基準開(本份:`origin/develop`)。**不推 `develop` / `main`、不 force push、不 `stash` / `reset` 丟棄別人的變更**;只推工作分支,**只開 MR、不合併**(用 GitLab API,環境變數 `GITLAB_TOKEN`)。
- 遇到衝突立即停止,依 `../AGENT.md` §9.3 列出影響,不自行解。
- 提交訊息 `<type>(<scope>): <中文說明>`,一次提交一件事;只提交本任務的檔案。

**範圍與紀律**

- 只讀 SmartIT:所有 SQL 只有 `SELECT`,條件一律用參數,SQL 文字只用程式內常數;不寫 SmartIT / NaNa。
- 權限代碼、路由、錯誤代碼以 Gateway docs 為準,不自創;新增 API 要有 `operationId`、`summary`、`description`、`x-permission`、`x-gherkin`、`x-audit-level`(`npm test` 會檢查)。
- **功能 MR 不改文件**:不改 `docs/API.md`、`docs/PROJECT-MAP.md`、`docs/SMARTIT-PLAN.md`、`docs/DevelopmentProcess/*`、架構資料與測試報告;這些由階段結束後統一寫。請在 MR 描述與最後回報列出「需要寫進文件的變更」清單(API 路徑與欄位、權限節點、錯誤代碼、規則門檻、畫面變動)。程式內註解與 OpenAPI(程式的一部分)照常寫。
- **測試不得刪減**:不得為了通過而刪除、放寬、跳過測試或調整門檻;新功能要補單元測試與前端掛載測試。
- 機密不進程式碼、文件、MR 或對話;不開啟 `.env*`。
- 新增套件前先說明理由。

**完成標準(MR 開出前都要過,貼結果)**

- backend:`npm run typecheck`、`npm test` 全過。
- frontend:`npx vue-tsc --noEmit`(或專案既有型別檢查指令)、`npx vitest run` 全過。
- 若動到 `deploy/gateway-rbac.yaml`:屬**敏感變更**,MR 描述寫明,**合併前必須有 Claude 的審查紀錄**(`docs/reviews/…` 或 MR 評論),並提醒 `rbac-test` 要在新映像啟動後執行。

**回報格式(最後一則訊息與 MR 描述)**:1. 分支 / commit / MR 編號 2. 做了什麼(逐項對照本手冊編號)3. 測試結果(指令與通過數 / 失敗數 / 略過數)4. 沒做或做不到的項目與原因 5. 需要寫進文件的變更清單 6. 風險與需要需求方決定的事。

---

## 1. 本份範圍

分支:`feature/smartit-si5-fix`,從 `origin/develop` 開,MR → `develop`。

### 1.1 小修 F1–F6

| 編號 | 要做什麼 | 位置 | 驗收 |
| --- | --- | --- | --- |
| F1 | 8 張指標卡等高:卡片 `align-items: stretch` 並給統一 `min-height`,或縮短說明文字使每張行數相同;寬螢幕單排與窄視窗兩列都要整齊 | `frontend/src/pages/smartit/WinUpdate.vue`(grid 約 L276–L288 與卡片樣式) | 寬 / 窄視窗截圖,8 張卡高度相同、頂端對齊 |
| F2 | 失敗排行加一行說明:「含 .NET / Office / Defender 等非 OS 更新;指標卡只算 OS 更新」;Defender 定義檔依版本合併為一列(以更新名稱去掉版本號分組)。**先確認後端分組邏輯再決定做法,不要改指標卡口徑** | `WinUpdate.vue`、`backend/src/modules/endpoints/winupdate.ts` | 排行有說明;Defender 不再佔多列 |
| F3 | 點 OS 版本分布的列時套用到**該版本**(`/endpoints` 新增 `version` 篩選),清單與篩選標籤明確顯示 | `WinUpdate.vue`、`routes.ts`、`service.ts` | 點「Windows 11 Pro 25H2」清單為 66 台 |
| F4 | 「有效到」日期欄加 `min`(今天,本地時區);伺服器端驗證保持不變 | `frontend/src/components/endpoints/EndpointMarkModal.vue` | 無法選今天以前;直接送過去日期仍回 400 |
| F5 | 「取消標記」加確認;異動紀錄的「取消」列保留被取消的標記種類與備註 | `EndpointMarkModal.vue`、`backend/src/infra/store/endpoints.ts`、`service.ts` | 取消後紀錄看得出取消了什麼;單元測試涵蓋 |
| F6 | CSV「標記時間」改成 `+08:00` 格式,與 Agent / 盤點時間一致 | `backend/src/modules/endpoints/service.ts`(匯出)與測試 | CSV 該欄為 `2026-12-08T09:14:37+08:00` |

F7(SmartIT TLS 不驗憑證)不在本次範圍,等公司 CA。

### 1.2 標記綁定事件單(需求方 2026-12-08 選方案 B,**照做,不重新討論**)

**決定**:保留現有 5 種標記(例外、追蹤處理中、已通知使用者、待汰換、已處理),**另加「建立 / 加到事件單」**,兩者**互相連結**:

- 標記存 **INC 編號**(標記資料新增選填欄位,例如 `incidentId`);
- 事件單的**證據**存電腦資訊(電腦名稱、IP、使用者 / 部門、OS / 組建、支援期限、最後 OS 更新、更新狀態);
- 「需處理未標記」**定義照舊**(停止支援 / 即將到期 / 落後且沒有有效標記);
- **不動資料庫 schema**(事件單已有證據表);標記仍存 `infra/store`(`marks.json`、`mark-history.json`),欄位向下相容,舊資料沒有 `incidentId` 照常運作;
- 沿用 `frontend/src/components/incident/MarkButton.vue`、`MarkDialog.vue`;事件來源新增 `endpoint`;`lookupKey` 用 SmartIT `serial`(開對話框時自動列同一台電腦未結案事件單,可選「加到既有事件單」或「另開新事件單」)。

**先讀**:`docs/INCIDENT-REPORT-PLAN.md` §3.2、§5;`backend/src/modules/incident/{routes,service,sources}.ts`;`frontend/src/components/incident/{MarkButton,MarkDialog}.vue`、`frontend/src/api/incident.ts`;`frontend/src/components/endpoints/EndpointMarkModal.vue`、`EndpointDetailDrawer.vue`;`backend/src/infra/store/endpoints.ts`、`modules/endpoints/service.ts`;`deploy/gateway-rbac.yaml`。

**要做**

1. 後端:`incident/sources.ts` 新增來源 `endpoint`(證據資料格式與清理規則仿 `pa` / `ad`;不放個資以外的敏感內容、不放原始 log);`openByKey('serial', …)` 支援以 serial 查同來源未結案單。
2. 標記資料加 `incidentId`(選填);`PUT /endpoint-marks/{id}` 接受並驗證;異動紀錄記錄 INC 編號;不新增資料表。
3. 前端:在「端點電腦」與「Windows 更新合規」清單列與明細抽屜加「建立 / 加到事件單」(用 `MarkButton`,權限 `netops.incident-page.write` + `netops.incident.write`,沒有權限完全不顯示);標記存檔後若選了事件單,標記顯示 INC 編號並連到 `/ops/incidents`;抽屜「標記紀錄」顯示關聯 INC。
4. 事件單那邊的證據要看得到電腦資訊(沿用既有證據顯示;必要時補 `endpoint` 來源的標籤文字)。
5. **權限**:優先沿用既有 `netops.incident-page.write` / `netops.incident.write`,**盡量不動 `deploy/gateway-rbac.yaml`**。若必須新增節點或調整 `includes`,視為**敏感變更**:MR 描述寫明,合併前要 Claude 審查紀錄。
6. 測試:後端單元測試(來源 `endpoint`、`incidentId` 驗證與舊資料相容、openByKey)、前端掛載測試(有 / 無權限、建立與加到既有)、`app.test.ts` 的 `x-permissions` 清單同步。

**不要做**:不改標記的 5 種種類;不改「需處理未標記」定義;不遷移舊標記資料(測試區現有 1 筆測試標記維持原樣);不新增資料表或 migration。

## 2. 分支與 MR

- 建議兩個提交群:`fix(smartit): F1–F6 …`、`feat(smartit): 端點標記可建立 / 加到事件單`;同一個 MR 或兩個 MR 皆可(若兩個,小修先)。
- MR 描述照本檔 §0 回報格式;若動 `gateway-rbac.yaml` 在最上方標註「敏感變更,待 Claude 審查」。
- 本份 MR 合併前,第 2 份(HEALTH)可從本份分支堆疊開,但**不先合併第 2 份**。

## 3. Claude 重驗(修完後,在測試區)

F1 卡片等高(寬 / 窄);F3 OS 列點選台數一致;F4 / F5 / F6;標記綁定:新增事件單、加到既有單、取消標記、viewer 無寫入;需求方補驗 6b(viewer 呼叫 `/api/netops/endpoints` 回 403)。
