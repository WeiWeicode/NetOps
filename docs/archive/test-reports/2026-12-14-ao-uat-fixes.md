# 2026-12-14 AO 測試區驗收修正測試報告

> 修正 `docs/archive/test-reports/2026-12-11-ao-3-7-uat.md` §3–§4 的 P1–P4 與需求方 2026-12-11 決定的三項(NaNa 補姓名部門、權限盤點 ④ 事件單按鈕、⑥ 行動裝置小節)。規格:`docs/archive/GEMINI-PROMPT-AO-UAT-FIX.md`(需求方 2026-12-14 改交 Claude)。

## 1. 環境

- 分支 / commit:`fix/ao-uat-findings` @ `996788e`(基準 `origin/develop` @ `e7d5e5b`);本機開發機,未部署
- 指令:
  - `backend/`:`npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build`
  - `frontend/`:`npm run typecheck`、`npm test`、`npm run build`
- 另以唯讀方式讀取測試區 PA 安全原則快照(Redis `netops:pa:policy:snapshot`,2026-12-14 00:25Z),確認 DN 格式。

## 2. 結果

| 專案 | 指令 | 結果 |
| --- | --- | --- |
| backend | typecheck | 通過 |
| backend | db:check-2012 | 通過(3 檔) |
| backend | test | 1008 通過 / 0 失敗 / 0 略過(262 suites) |
| backend | build | 通過 |
| frontend | typecheck | 通過 |
| frontend | test | 527 通過 / 0 失敗 / 0 略過(66 檔) |
| frontend | build | 通過 |

審查:`code-reviewer`(無必須修正;建議 1–4、7 已修)、`security-auditor`(無 Critical / High;M1 已修,M2、L1 交需求方決定,L2 已修,L3 寫進 API.md)。

## 3. 失敗項目

無。

## 4. 各項修正與覆蓋測試

| 項目 | 測試 |
| --- | --- |
| P1 DN 解析(含 `ou=vpn group` 空白、大小寫混合、逗號旁空白、對不到的 DN、其他網域同名、sam 與 CN 不同、無 dc=) | `backend/test/unit/ao6-vpn-usage-consistency.test.ts`「P1 PA 規則以完整 DN 指定群組」7 項 |
| P1 V6 `authorizedGroupsChecked` > 0、V7 不再誤報 no-pa-rule、Group Mapping DN | 同上「V6」「V7」兩項 |
| P2 內建群組只放過預設片語(冒名、sam 不同、跳脫逗號、真內建群組被寫密碼仍遮罩、異動逐筆) | `backend/test/unit/ao-uat-p2-builtin-mask.test.ts` 4 項 |
| P3 冷卻倒數、同值重新倒數、卸載清計時器 | `frontend/test/adObjects.mount.test.ts`「P3 立即同步冷卻秒數倒數」 |
| P4 台灣時間、結束日含整天 | `backend/test/unit/ao-uat-p4-taipei-range.test.ts` 3 項、`frontend/test/dates.test.ts`「P4 taipeiEventRange」2 項 |
| NaNa 補姓名部門(補值規則、失敗冷卻、日誌不含個資、快取、並行共用、服務整合) | `backend/test/unit/ao-uat-nana-enrich.test.ts` 6 項、`ao6-vpn-usage-consistency.test.ts`「NaNa 補姓名部門帶到網域物件清單與 V6 名單」、`frontend/test/adObjects.mount.test.ts`「姓名部門來源標示」 |
| ④ 每列開事件單、⑥ 行動裝置小節 | `frontend/test/ao7SmartItLinkage.mount.test.ts`「④」「⑥」、`backend/test/unit/ao7-smartit-linkage.test.ts`(iPhone 連線另列、`isMobileVpnOs`) |

## 5. 可能問題

- **P1 實際對應數量未在測試區驗證**:測試區快照 173 條規則中 34 條 VPN 規則,`sourceUsers` 去重後 36 個 DN(gsmc 25、wholesun 11);Group Mapping `gsmctw_AD` 27 筆、`wholesun_AD` 11 筆。AD VPN 群組 26 組(gsmc)。預期 gsmc 的 25 個 DN 若在 AD 存在同 DN 或同 (網域, CN) 群組即可對到;wholesun 11 個要該網域已納管才會對到。讀取測試區 AD 群組清單的唯讀查詢未執行,需求方複驗時確認數字。
- **P2 片語清單依 Windows 預設說明推定**:中文版預設說明實際用字若不是「密碼編譯」「密碼複寫」「密碼複製」,那 3 個群組仍會被遮罩(誤判方向是安全的)。複驗時看健康檢查「說明欄疑似含密碼」。
- **NaNa 個資流向(security-auditor M2)**:權限盤點 / 網域物件抽屜開事件單時,草稿會帶 `displayName`、`department`(白名單允許),補值後會把 NaNa 姓名部門長期存進事件單,`netops-viewer` 可看事件單。需求方決定是否接受。
- **查詢字串日誌(security-auditor L1,原本就有)**:`GET /v1/ad/objects?q=` 用姓名或部門搜尋時,`q` 會進 Fastify 存取日誌;補值後這種搜尋會開始有結果。
- 前端測試輸出有 `ECONNREFUSED 127.0.0.1:3000` 雜訊(原本就有,測試仍通過)。

## 6. 建議的處理項目

1. 需求方在測試區複驗:VPN 群組 PA 規則、V6 群組數、V7「③ 有成員但無啟用 PA 規則」筆數、健康檢查遮罩、冷卻倒數、事件單時間範圍、姓名部門來源標示、④ 按鈕、⑥ 行動裝置。
2. 決定 M2(事件單是否保存 NaNa 部門 / 標題帶姓名)。
3. 另開項目:存取日誌遮罩 `q` 參數(L1)。
