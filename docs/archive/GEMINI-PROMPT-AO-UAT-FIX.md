# 給 Gemini:AO 測試區驗收問題修正(!303 驗收報告 P1–P4 與觀察項)

> 需求方 2026-12-11 決定:驗收問題全部交 Gemini 修;AD 部門空白時用 NaNa 補。修好、Claude 審查、子串複驗後才上正式區。先貼這份,做完再貼 KB-1 那份。

---

## 提示詞

請修正 NetOps AO 系列在測試區驗收發現的問題。本機原目錄(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`),不開 worktree。

### 先讀
- 驗收報告 `docs/archive/test-reports/2026-12-11-ao-3-7-uat.md` §3、§4(MR !303;已合併就直接讀 develop 上的檔案,還沒合併就用 `git show origin/docs/ao-3-7-uat:docs/archive/test-reports/2026-12-11-ao-3-7-uat.md` 讀)
- `docs/AD-OBJECT-VPN-PLAN.md` §5.3、§6、§7

### 分支
`git fetch origin` → 從最新 `origin/develop` 開 `fix/ao-uat-findings`。

### 必須修正

**P1(高)PA 規則用完整 DN 寫群組,VPN 群組全部對不到規則**
- 測試區 PA 快照的 `sourceUsers` 是 `cn=vpn-gsmc-bpm,ou=vpn group,dc=gsmc,dc=com,dc=tw` 這種完整 DN;`backend/src/modules/ad-directory/core/vpn-groups.ts` 的 `parsePolicySourceUser` 只處理 `網域\名稱`、`名稱@網域`、純名稱,所以 26 個群組 `paRules` 全空,V6 檢查 0 個群組卻顯示「全部有使用」,V7 誤報 23 筆。`usage-consistency.ts` 用同一個函式。
- 改法:`parsePolicySourceUser` 支援 DN:優先用 DN(不分大小寫、去掉多餘空白)直接對 `ad_object.dn`;對不到時取第一個 `cn=` 當名稱、由 `dc=` 組出網域,再用 `(domain, sam 或 name)` 對。PA Group Mapping 的 `includeGroups` 也是 DN,一併用同一套解析。
- **DN 解析集中一處,重用現有程式(照做)**:`backend/src/modules/vpn/core/usage-consistency.ts` 的 `matchGroupMappingEntry()`(約 L667–708)已經會處理 DN:先用完整 DN 查 `byDn`,再用私有函式 `extractDomainFromDn()`(`dc=gsmc,dc=com,dc=tw` → `gsmc.com.tw`)、`extractCnFromDn()`(取第一個 `cn=`)查 `(domain, sam/name)`。請:
  1. 把 `extractDomainFromDn()`、`extractCnFromDn()` 搬到 `ad-directory/core/vpn-groups.ts` 並匯出(或放同層共用的 core 檔),`usage-consistency.ts` 改為匯入,不留兩份。
  2. `parsePolicySourceUser()` 遇到含 `cn=` 與 `dc=` 的字串時回傳 `{ domain: 由 dc= 組出的網域, netbios: null, sam: CN 轉大寫, dn: 正規化後的 DN }`(新增選填欄位 `dn`);原本三種格式的回傳不變。
  3. `resolveVpnGroups()`(約 L281–291)先用 `parsed.dn` 對群組的 `dn` 索引(新增 `byDn`,鍵為小寫、逗號兩側去空白),對不到再走 `(domain, sam)`。
  4. 三個呼叫點都要吃到新邏輯:`resolveVpnGroups()`、`computeVpnConsistencyCheck()`(約 L798)、`matchGroupMappingEntry()`(約 L711;它自己的 DN 分支改用共用函式)。V6 `computeVpnUsageAudit()` 讀的是 AD 目錄快照的群組與規則對應,P1 修好後要確認它檢查的群組數不再是 0。
  - 這是 graphify 知識圖與 CodeGraph 追出來的路徑(驗收報告 §4、本提示詞 P1 都指向 `parsePolicySourceUser()`),2026-12-11 補充。
- V6:`authorizedGroupsChecked = 0` 時不可顯示「全部有使用」,改顯示「沒有可檢查的授權群組(群組未對應到 PA 規則)」。
- 補測試:用驗收報告裡的實際 DN 格式(含 `ou=vpn group` 這種有空白的 OU)、大小寫混合、對不到的 DN。

**P2(低)內建群組說明被誤判含密碼**
- `Allowed / Denied RODC Password Replication Group`、`Cryptographic Operators` 等 Windows 內建群組的說明被遮罩。
- 改法:`core/mask.ts` 對位於 `CN=Builtin`、`CN=Users` 的 Windows 預設群組(以 DN 與內建群組名稱清單判斷,清單放設定)不套密碼遮罩;其他物件規則不變。補測試(內建群組不遮罩、一般使用者說明 `Password1234` 仍遮罩)。

**P3(低)「立即同步」冷卻秒數不倒數** — `frontend/src/pages/ad/Objects.vue`:比照 `pages/firewall/Policies.vue` 的計時器寫法倒數,到 0 恢復按鈕;元件卸載時清計時器。補掛載測試。

**P4(低)事件單時間範圍偏 8 小時** — 從 VPN / AD 頁開事件單時,查詢期間 12-05 ~ 12-11 變成 12/05 08:00 ~ 12/11 08:00。追查日期字串轉時間的地方(前端 `MarkDialog.vue` 帶入的範圍、`incident/sources.ts` 的 `ad-object` 來源),日期一律以台灣時間(+08:00)解讀,結束日含整天。補測試。

### 一起做(需求方決定與驗收觀察)

- **部門 / 姓名用 NaNa 補(需求方 2026-12-11 決定,照做)**:AD 的 `department`、`title` 534 人全部空白。網域物件頁、VPN 群組成員、權限盤點、V6 / V7 名單顯示姓名部門時:AD 有值用 AD;AD 空白且帳號是工號時,用 NaNa 人員資料補(沿用 SmartIT 端點資訊已有的 NaNa 讀取,`infra/mssql/smartit.ts` 的 `fetchNanaPeople` 或現有快取);畫面標示來源(AD / NaNa)。非工號帳號維持 AD `displayName`。NaNa 讀不到時不影響頁面。
- **權限盤點 ④(AD 找不到帳號)** 的列加「建立 / 加到事件單」按鈕,和其他項一致。
- **權限盤點 ⑥(VPN 主機不在 SmartIT)**:作業系統為 iOS / Android 的連線另列「行動裝置」小節(不算疑似非公司電腦),其餘照舊。

### 規則
- 不需要 migration;不推 develop / main、不 force push、不自己合併;測試失敗不得刪除、放寬或跳過。
- 資料只經 `infra/*` 具名函式;日誌不印姓名、部門、說明。
- 更新 `docs/API.md`(若回應欄位有變)、`docs/DevelopmentProcess/` 修正紀錄;寫測試報告 `docs/test-reports/2026-12-11-ao-uat-fixes.md`。

### 完成標準與回報
- 後端 typecheck、`db:check-2012`、test、build;前端 typecheck、test、build 全過;MR pipeline 通過。
- 只推 `origin`(GitLab;GitHub 只同步 develop / main,工作分支不推),開 MR 到 `develop`(只開不合併),描述列 P1–P4 與三個一起做的項目各怎麼改、哪個測試覆蓋,審查者:Claude。完成後停下,告訴需求方「請 Claude 審查 !xxx」。
