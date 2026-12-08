# 測試報告:SmartIT 端點資訊(SI-0 ~ SI-4)

## 1. 環境

| 項目 | 內容 |
| --- | --- |
| 分支 | `feature/smartit-winupdate`(由 `origin/develop` `0fdaa78` 開出) |
| 部署區 | 本機開發機(未上測試區) |
| 後端 | `cd backend && npm run typecheck && npm test` |
| 前端 | `cd frontend && npx vue-tsc --noEmit -p tsconfig.json && npx vitest run`;畫面:`MOCK=admin` 假 Gateway(`npm run dev`,port 5194) |
| 正式資料試算 | 經主機 2 測試區 `netops-api` 容器以唯讀帳號 `netops_reader` 讀 SmartIT(`smartit`、`hotfix`、`hotfixlog` 近 400 天、`agent_status`),在開發機以 `createEndpointService` 離線計算;資料只放開發機暫存目錄,不進版控 |

## 2. 結果

| 項目 | 通過 | 失敗 | 略過 |
| --- | --- | --- | --- |
| 後端單元測試(全部) | 770 | 0 | 0 |
| 其中 `test/unit/endpoints.test.ts` | 16 | 0 | 0 |
| 前端測試(全部,58 檔) | 464 | 0 | 0 |
| 型別檢查(後端、前端) | 通過 | — | — |

正式資料試算(2026-12-08):在用電腦 283 台;停止支援 199、更新落後 39、即將停止支援 5、正常 40、無法判斷 0;近 30 天 OS 更新失敗 6 台;Agent 逾 30 天未回報 52;盤點逾 30 天 201;可能已購 ESU 8。主管截圖(11/30)為 282 / 199 / 38 / 2 / 43 / 54,差異來自資料日期,以及「即將停止支援」把 Server 2016、LTSC 2021(2027-01-12 到期)算入。

畫面(mock):指標卡點選套用篩選、「需處理未標記」= `flag=attention`(51 台)、失敗排行點選 = `failed=<標題>`(10 台,顯示篩選標籤)、標記後清單與指標卡即時更新、明細抽屜 4 個分頁、側欄「SmartIT 端點資訊」位於 AD 網域與事件與報告之間。

## 3. 失敗項目

無。過程中修正:

- `test/unit/app.test.ts`:新權限 `netops.endpoint.read`、`netops.endpoint-mark.write` 未列在 `src/openapi.ts` 的 `x-permissions` → 補上(程式錯誤,未改測試)。
- 新測試檔型別錯誤(`lines[0]` 可能為 undefined)→ 修正測試寫法。

## 4. 可能問題

| 風險 | 說明 | 相關檔案 |
| --- | --- | --- |
| 冷快取第一次讀取耗時 | 一次讀電腦 + hotfix 彙總 + 近 400 天安裝紀錄(約 3.6 萬筆)+ NaNa。開發機經容器讀取各約數秒,未在測試區量測;已設 `x-timeout-ms: 60000` 並於啟動時預熱 | `backend/src/modules/endpoints/{service,routes}.ts`、`app.ts` |
| SmartIT 讀取失敗 | 改為:有舊快照就沿用並回 `lastError`(畫面顯示黃色提醒);沒有舊快照回 424;失敗後 15 秒內不重連 | `service.ts` |
| 支援期限推估 | Windows 11 26H2 微軟未公告,標「推估」 | `lifecycle.ts` |
| 盤點逾期 | 201 台的 OS 組建來自 30 天前的完整盤點,組建分布可能比實際舊;「最後 OS 更新」用每天更新的安裝紀錄,較準 | — |
| `hotfixlog.installdate` 字串比較 | 取近期紀錄用 `>= 'YYYY/MM/DD'`;抽樣全部是此格式(0 筆例外),格式改變會漏 | `infra/mssql/smartit-endpoints.ts` |
| 標記檔案 | `infra/store` 同步讀寫,單一容器;尚未加入 NAS 每日備份(企劃 Q2) | `infra/store/endpoints.ts` |
| 權限 | API 權限只在 BFF 檢查;測試區要確認 viewer 呼叫 `/api/netops/endpoints` 回 403 | `deploy/gateway-rbac.yaml` |

## 5. 建議的處理項目

1. 測試區驗收(SI-5):量測冷快取讀取時間、核對 10 台電腦的狀態與 SmartIT 主控台一致、viewer 403、標記與匯出。
2. `deploy/gateway-rbac.yaml` 屬敏感變更,合併前請 Gemini 審查並留紀錄。
3. 企劃 Q1–Q6 由需求方決定(標記儲存、NAS 備份、門檻、26H2 期限、release health 連線、主管檢視權限)。
4. 程式碼審查(Claude `code-reviewer` 子代理)提出的 3 項必修與 #4–#6、#8、#9、#12–#14、#16 已修正並補測試;未處理:#10(重新整理用讀權限,冷卻 60 秒,只給 admin)、#11(未設定回 503,與 AV-1 既有行為一致)、前端未補掛載測試。
