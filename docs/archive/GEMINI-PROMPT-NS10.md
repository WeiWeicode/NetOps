# 給 Gemini:NS-10 NAS 關聯分析與 AI 摘要

> 需求方 2026-12-15 決定:NS-5b ~ NS-10 由 Gemini 實作、Claude 審查;NAS 與主機的實際操作由需求方與 Claude 做,**Gemini 不操作**。
> 依賴:NS-8 已合併。與 NS-9(前端)可並行,但兩者不改同一批檔案。**開工條件還包括:主機 3 時間已同步**(見下)。
> **註記(2026-12-16):主機 3 時間已同步這項開工條件已由 NQ27 取代,見 [GEMINI-PROMPT-NS9-10-RUN.md](GEMINI-PROMPT-NS9-10-RUN.md)。**

---

## 提示詞

你要在 NetOps repo(`D:\檔案分享\程式碼\GigaNexusAI\NetOps`,本機原目錄,不開 worktree)做 **NS-10**:規劃書 §5.5 的關聯(AD、VPN、IP 對照表、SmartIT、PA)與 AI(`nas-insight`、`nas-finding`,只送彙總)。由你實作,Claude 審查。

### 分支與開工條件
- **相依**:NS-8 已合併 `develop`。還沒合併就停下回報,不要自己從別的分支開工。
- 開工前 `git status` 要乾淨,不乾淨就停下回報。`git fetch origin`,再 `git switch develop && git pull --ff-only`,從**最新的 `develop`** 開 `feature/nas-correlation`。
- 建 MR 時**勾選 Squash commits**(用 GitLab API 建 MR 時帶 `squash: true`),避免中間 commit 進 `develop` 歷史。
- **開工前確認主機 3 時間已同步**(規劃書 §11 R12):原因是主機 2、3 的 Windows 時間沒有同步任何來源(NAS 的 NTP `gsmc-dc3` 是對的);**主機 2 已於 2026-12-15 校正,主機 3 由需求方另外安排**,要先完成(正式區 `receivedAt` 才準)。向需求方或 Claude 確認主機 3 已完成;**還沒完成就停下回報,不要自己決定**。2026-12-15 14:07 以前的測試區資料,`receivedAt` 比真實時間慢約 32 秒,關聯比對用 NAS 訊息自己的時間。

### 先讀
1. `AGENT.md`(全部;特別是「AI 分工」、§5、§7.2、§7.4、§8)
2. `docs/NAS-SYSLOG-PLAN.md`:**§5.5(關聯)**、§5.1–§5.2(用到關聯的規則)、§6.2(`POST /v1/ai/explanations` 的新 `kind`)、§6.4、§7(第 1、8 項)、§8(NS-10)、§10(含 NQ9、NQ15 與「NQ16–NQ20」)、§11(R11、R12)
3. `docs/NAS-SYSLOG-PARSING.md`(帳號正規化:`DOMAIN\user`、本機帳號)
4. `docs/AD-VIZ-PLAN.md`、`docs/AD-OBJECT-VPN-PLAN.md`、`docs/VPN-REPORT-PLAN.md`、`docs/SMARTIT-PLAN.md`、`docs/ARCHITECTURE.md`(D50:姓名不進快取、AI 只送地端主機)
5. 現有範本(先用 `codegraph explore "<問題>"`):
   - AD:`backend/src/infra/clickhouse/ad-reader.ts`、`backend/src/modules/{ad,ad-viz,ad-directory}/`
   - VPN:`backend/src/modules/vpn/`;IP 對照表:`backend/src/modules/ip-names/`;SmartIT 端點:`backend/src/modules/endpoints/`;PA 流量:`backend/src/modules/{pa-query,pa-heat}/` 與 `backend/src/infra/clickhouse/reader.ts`
   - AI:`backend/src/modules/ai/{routes,service,core/}`(既有 `kind`、SSE、彙總怎麼組、`sanitize`)
   - NS-8 的 `backend/src/modules/nas/`(規則、API 回應型別裡預留的 `correlation`、`dataComplete`、`incompleteReasons`)
6. 格式範本:`docs/archive/GEMINI-PROMPT-NS5.md`、`docs/archive/GEMINI-PROMPT-NS2.md`

### 需求方決定(照做,不要重新討論)
- **NQ16**(需求方 2026-12-15):「NS-5b 到 NS-10 一次寫完」(提示詞)。意思是提示詞一次備齊、你依序做完;**每批各自一個 MR,上一批合併 `develop` 後才開下一批**,不合併成一個 MR。
- **NQ9**:AI 可送「彙總 + 帳號 / 姓名」(地端 AI 主機,同 D50 ②);**不送路徑、檔名、原始訊息(`message`、`raw`)**。
- **NQ15**:GSMCTW 網域帳號可對到姓名 / 部門 / OU / 群組;`WHOLESUN\`、`GSC\`、`GIGAS…\` 等其他網域帳號**對不到**,畫面標「外部網域帳號」並顯示網域,規則照常以帳號字串與來源 IP 計算。
- **D50 ①**:關聯在 `netops-api` 回應前才連動,**姓名不進快取**。
- **NQ17**:SMB 登入失敗的替代來源是 AD 4625 / 4771(AD 帳號)+ DSM 自動封鎖(本機帳號),NS-8 已做規則;本批把 AD 關聯接到證據與明細。
- **NQ8**:關聯結果含姓名、IP 對應,只給 `netops-admin`(沿用 NS-8 的權限,不新增節點)。
- **R12 / NQ20**:時間差已查明(主機 Windows 時間未同步,主機 2 已校正),開工條件是**主機 3 時間已同步**(見上方);跨資料源關聯仍用 ±容許秒數(設定值,預設 120 秒,不要縮到 32 秒以內)。

### 範圍(這次做)
1. **關聯**(`netops-api` 回應前才查、唯讀;結果填進 NS-8 預留的 `correlation`):
   - **NAS 帳號 ↔ AD**:同時段同帳號查 `ad_events`:AD 也失敗 → 密碼錯誤 / 暴力破解旁證;AD 4740 鎖定 → 標在 NA-5;帳號在 AD 網域物件已停用卻成功登入 → 升 critical。DC 端欄位對應以 NS-8 實況為準,**不明就停下問**。
   - **來源 IP ↔ IP 對照表 / SmartIT**:`src_ip` 查姓名、部門與端點(電腦名稱、使用者);**IP 的使用者 ≠ 登入帳號**時加註「帳號與電腦使用者不符」。
   - **來源 IP ↔ VPN**:`src_ip` 落在 VPN 位址池時查同時段 VPN 連線帳號;VPN 帳號 ≠ NAS 帳號 → 升級(NA-8、NA-3)。
   - **來源 IP ↔ PA 流量 / 威脅**:NF-5 / NF-6 發生時查同時段 `src_ip` → NAS IP 的 PA 流量位元組數佐證;同 IP 近期 PA 威脅 log 加註(NF-1 ~ NF-4)。**NAS 與用戶端在同一網段時 PA 看不到流量〔待確認網段架構〕**:查不到要標「PA 看不到(同網段或未經 PA)」而不是「沒有流量」。
   - **關聯失敗一律標「資料不完整」**:任何一個關聯來源連不上、逾時、查詢失敗、部分來源沒資料,該筆 `dataComplete: false`,`incompleteReasons` 寫明哪個來源(例 `smartit-unavailable`);**不回看起來正常的空結果**(`AGENT.md` §5)。關聯逾時要有上限,不拖垮 10 秒路由逾時(D6)。
   - 姓名不寫進任何快取;快取只能存無姓名的結果。
2. **AI**(在既有 `POST /v1/ai/explanations` 新增 `kind: nas-insight`(總覽彙總)、`nas-finding`(單筆發現彙總);權限 `netops.ai.use` + `netops.nas.read`):
   - 只送**彙總**:筆數、共用資料夾名稱、副檔名分布、時間分布、規則結果、帳號 / 姓名(NQ9)。**不送完整路徑、檔名、原始訊息、權杖**。
   - 在組 prompt 的唯一出口加白名單 / 清理,並有測試保證(見下)。AI 主機位址只從設定讀(`LLM_URL`),不寫死。
3. **事件單證據**:確認 NS-8 的 `sanitize` 與 AI / 關聯新增的欄位**不會把路徑、`message` 或姓名以外的個資帶進證據**(需要時補強並補測試)。
4. (**選做,先問需求方**)每日統計(RP)加 `nas` 指標(登入失敗、發現數):若需要 SQL Server migration,**只寫不套**,MR 描述第一行寫「合併前必須先套 migration」。需求方沒答應就不做,在報告列為建議。

**不做**:前端(NS-9)、新增資料表或寫入、改規則門檻、自動封鎖或任何寫入 NAS / PA / AD 的動作。

### 測試
- **關聯單元 / 整合**:每種關聯有結果;**每個關聯來源失敗(連不上、逾時、5xx)時 `dataComplete: false` 與對應 `incompleteReasons`**;部分來源成功時只標失敗的那一個;外部網域帳號標示;「帳號與電腦使用者不符」;VPN 帳號不符升級;時間差補償的邊界(剛好在容許秒數內 / 外);姓名不進快取。
- **AI 不含路徑**:以含完整路徑、檔名、`message`、`raw` 的 fixture 呼叫 `nas-insight` / `nas-finding`,**攔截實際送往模型的 prompt 內容**,斷言其中不含任何路徑片段、檔名、原文;但含彙總計數、資料夾名稱、副檔名分布與帳號 / 姓名。
- `test:int`(真 ClickHouse + Redis,一次性本機容器)有改到查詢才需要跑,沒跑就寫「沒有跑」與原因。
- `npm run typecheck`、`npm run build`、`npm test`。
- 測試報告 `docs/test-reports/YYYY-MM-DD-ns-10.md`(格式見 `AGENT.md`「AI 分工」)。

### 規則(違反就退回)
- 不推 `develop` / `main`、不 force push;**只開 MR(→ `develop`),不合併**;分支只推 `origin`。遇到衝突停下,依 `../AGENT.md` §9.3 列出影響。
- **建 MR 時勾選 Squash commits**(API 帶 `squash: true`)。
- **測試失敗不得刪除、放寬、跳過或調整門檻**;修正程式本身的錯誤可以。無法修正時寫進測試報告,說明原因與建議。
- **樣本與任何真實資料(帳號、IP、主機名稱、路徑、權杖)都不可進 repo**(程式、測試、文件、MR 描述、commit 訊息都一樣);測試資料用假值另外寫。
- **不寫入測試區 / 正式區**、不連 NAS、不登入主機、不改主機防火牆;不在對話或檔案放任何密碼、金鑰、Token,不開啟 `.env`。需要在主機或 DSM 上做的事,寫成步驟交給需求方與 Claude。
- 不改 `pa-collector/`;不重啟、不重建 `netops-pa`、`netops-ad-receiver`。
- 只改本次需要的檔案;新增套件前先問。
- **敏感變更**(本批預期沒有;若選做的 RP 指標需要 SQL Server migration,migration 算敏感變更)合併前**需要 Claude 審查紀錄**;MR 描述列出這些檔案並寫「審查者:Claude」。
- **功能 MR 不改 `docs/HANDOFF.md`、`docs/API.md`、`docs/PROJECT-MAP.md`、`docs/IMPL-PLAN.md`**,需要更新的內容列在回報裡。修正紀錄照 `AGENT.md` §11 寫在 `docs/DevelopmentProcess/BackendCorrection.md`(新紀錄加在最上方)。
- **遇到要需求方決定的事就停下來問**;規劃書寫不清楚或和現有程式、樣本衝突時也一樣。

### 回報
1. MR 編號、分支、commit(MR 描述寫明已勾 Squash)
2. 做了什麼、對應規劃書哪一節
3. 主機 3 時間同步的確認(誰確認、何時)與容許秒數設定
4. 每種關聯的資料來源、失敗時的 `incompleteReasons` 清單
5. AI prompt 的出口白名單說明與測試證明
6. 選做項目(RP 指標)是否做、需求方答覆
7. 測試指令與結果(通過 / 失敗 / 略過)、測試報告路徑;`test:int` 沒跑到要寫「沒有跑」與原因
8. 敏感變更清單(請 Claude 審查)
9. 要補進 `HANDOFF` / `API.md` / `PROJECT-MAP` / `IMPL-PLAN` 的內容(你沒改的)
10. 與規劃書不同的地方與理由、需要需求方決定的事
